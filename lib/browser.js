"use strict";
/*
 * The browser half of reach: drive a real Chrome/Chromium over CDP.
 * Every command returns { text, image?, file? } and never prints, so the same
 * code backs both the `browsectl` CLI and the MCP server.
 */

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { CDP } = require("./cdp");
const P = require("./page-scripts");

const HOME = os.homedir();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function which(bin) {
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    const f = path.join(dir, bin);
    try { fs.accessSync(f, fs.constants.X_OK); if (fs.statSync(f).isFile()) return f; } catch {}
  }
  return null;
}

function findChrome() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  const names = ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser", "brave-browser", "brave", "microsoft-edge", "microsoft-edge-stable", "vivaldi"];
  for (const n of names) { const p = which(n); if (p) return p; }
  const fixed = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/snap/bin/chromium",
    "/var/lib/flatpak/exports/bin/com.google.Chrome",
    "/var/lib/flatpak/exports/bin/org.chromium.Chromium",
  ];
  return fixed.find((p) => fs.existsSync(p)) || null;
}

/* Chrome ignores --remote-debugging-port on its default data dirs (Chrome 136+). */
const DEFAULT_PROFILE_DIRS = [
  ".config/google-chrome", ".config/google-chrome-beta", ".config/chromium",
  ".config/BraveSoftware/Brave-Browser", "Library/Application Support/Google/Chrome",
].map((p) => path.join(HOME, p));

/* Where a user's everyday browser keeps its profile (and DevToolsActivePort when debugging is allowed). */
const USER_DATA_DIRS = [
  ".config/chromium", ".config/google-chrome", ".config/google-chrome-beta", ".config/google-chrome-unstable",
  ".config/BraveSoftware/Brave-Browser", ".config/microsoft-edge", ".config/vivaldi",
  "Library/Application Support/Google/Chrome", "Library/Application Support/Chromium",
  "Library/Application Support/BraveSoftware/Brave-Browser",
].map((p) => path.join(HOME, p));

function config() {
  const stateDir = process.env.REACH_STATE_DIR || path.join(process.env.XDG_DATA_HOME || path.join(HOME, ".local", "share"), "reach");
  let settings = {};
  try { settings = JSON.parse(fs.readFileSync(path.join(stateDir, "settings.json"), "utf8")); } catch {}
  const mode = (process.env.BROWSER_MODE || settings.browserMode || "managed").toLowerCase() === "user" ? "user" : "managed";
  // 9222 is what browsers pick when the user allows remote debugging, so the managed browser uses 9333.
  const port = Number(process.env.BROWSER_CDP_PORT || settings.managedPort || 9333);
  const runtime = process.env.XDG_RUNTIME_DIR && fs.existsSync(process.env.XDG_RUNTIME_DIR) ? path.join(process.env.XDG_RUNTIME_DIR, "reach") : path.join(stateDir, "run");
  return {
    mode,
    port,
    base: `http://127.0.0.1:${port}`,
    stateDir,
    settingsFile: path.join(stateDir, "settings.json"),
    runDir: runtime,
    stateFile: path.join(stateDir, mode === "user" ? "browser-user.json" : `browser-${port}.json`),
    profileDir: process.env.BROWSER_PROFILE_DIR || path.join(stateDir, "chrome-profile"),
    userDataDir: process.env.BROWSER_USER_DATA_DIR || settings.userDataDir || null,
    headless: /^(1|true|yes)$/i.test(process.env.BROWSER_HEADLESS || ""),
    autolaunch: !/^(0|false|no)$/i.test(process.env.BROWSER_AUTOLAUNCH || ""),
    dialog: (process.env.BROWSER_DIALOG || "auto").toLowerCase(),
  };
}

function portOpen(port, timeout = 800) {
  return new Promise((resolve) => {
    const s = net.createConnection({ host: "127.0.0.1", port });
    const done = (v) => { s.destroy(); resolve(v); };
    s.setTimeout(timeout, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

/** Find the user's running browser that has "Allow remote debugging" switched on. */
async function findUserBrowser(preferred) {
  const dirs = preferred ? [preferred, ...USER_DATA_DIRS.filter((d) => d !== preferred)] : USER_DATA_DIRS;
  for (const dir of dirs) {
    let txt;
    try { txt = fs.readFileSync(path.join(dir, "DevToolsActivePort"), "utf8"); } catch { continue; }
    const [portLine, wsPath] = txt.trim().split(/\r?\n/);
    const port = Number(portLine);
    if (!port || !wsPath) continue;
    if (await portOpen(port)) return { dir, port, wsUrl: `ws://127.0.0.1:${port}${wsPath}` };
  }
  return null;
}

const USER_MODE_HELP =
  "No running browser allows remote debugging. In your browser open chrome://inspect/#remote-debugging and turn on " +
  "\"Allow remote debugging for this browser instance\" (Chrome/Chromium 144+). Or switch back with: browsectl use managed";

class Browser {
  constructor(cfg = config()) { this.cfg = cfg; }

  /* ------------------------------ plumbing ------------------------------- */

  async http(pathname, { method = "GET", timeout = 5000 } = {}) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeout);
    try {
      const r = await fetch(this.cfg.base + pathname, { method, signal: ctrl.signal });
      const body = await r.text();
      if (!r.ok) throw new Error(`${method} ${pathname}: HTTP ${r.status} ${body.slice(0, 200)}`);
      try { return JSON.parse(body); } catch { return body; }
    } finally { clearTimeout(t); }
  }

  /** Managed mode: the automation browser's /json/version, or null when it is down. */
  async version() {
    if (this.cfg.mode === "user") {
      const u = await findUserBrowser(this.cfg.userDataDir);
      return u ? { Browser: `your browser (${u.dir})`, ...u } : null;
    }
    try { return await this.http("/json/version", { timeout: 1500 }); } catch { return null; }
  }

  brokerPaths(port) {
    const base = path.join(this.cfg.runDir, `broker-${port}`);
    return { sock: `${base}.sock`, status: `${base}.status`, pid: `${base}.pid`, log: `${base}.log` };
  }

  /** User mode: make sure a broker holds an approved connection to the user's browser. */
  async ensureBroker() {
    const u = await findUserBrowser(this.cfg.userDataDir);
    if (!u) throw new Error(USER_MODE_HELP);
    const bp = this.brokerPaths(u.port);
    const tryConnect = async () => {
      const c = new CDP(`unix:${bp.sock}`);
      try { await c.connect(1500); return c; } catch { return null; }
    };
    let conn = await tryConnect();
    if (conn) return conn;

    fs.mkdirSync(this.cfg.runDir, { recursive: true, mode: 0o700 });
    for (const f of [bp.status, bp.sock]) { try { fs.unlinkSync(f); } catch {} }
    const log = fs.openSync(bp.log, "a");
    const child = spawn(process.execPath, [path.join(__dirname, "broker.js"), u.wsUrl, bp.sock], { detached: true, stdio: ["ignore", log, log] });
    child.unref();
    fs.closeSync(log);

    const deadline = Date.now() + 120000;
    let hinted = false;
    while (Date.now() < deadline) {
      await sleep(250);
      let st = {};
      try { st = JSON.parse(fs.readFileSync(bp.status, "utf8")); } catch {}
      if (st.state === "ready" && (conn = await tryConnect())) return conn;
      if (st.state === "failed" || st.state === "closed") {
        throw new Error(`your browser refused the connection (${st.error || st.state}). Click "Allow" when it asks, and keep chrome://inspect/#remote-debugging enabled.`);
      }
      if (!hinted && Date.now() > deadline - 117000) {
        hinted = true;
        process.stderr.write("browsectl: approve the remote-debugging prompt in your browser (asked once per browser session)…\n");
      }
    }
    throw new Error("timed out waiting for you to approve the connection in your browser");
  }

  /** One browser-level connection (direct in managed mode, through the broker in user mode). */
  async connectBrowser() {
    if (this.cfg.mode === "user") return this.ensureBroker();
    const v = await this.version();
    if (!v) throw new Error(`Chrome is not running on ${this.cfg.base}. Start it with: browsectl launch`);
    const c = new CDP(v.webSocketDebuggerUrl);
    await c.connect();
    return c;
  }

  async browserCall(fn) {
    const c = await this.connectBrowser();
    try { return await fn(c); } finally { c.close(); }
  }

  async pages() {
    const { targetInfos } = await this.browserCall((c) => c.send("Target.getTargets"));
    return targetInfos
      .filter((t) => t.type === "page" && !/^(devtools|chrome-extension):/.test(t.url))
      .map((t) => ({ id: t.targetId, title: t.title, url: t.url }));
  }

  readState() {
    try { return JSON.parse(fs.readFileSync(this.cfg.stateFile, "utf8")); } catch { return {}; }
  }

  writeState(patch) {
    // Bookkeeping must never fail a command (sandboxed agents may not be able to write here).
    try {
      const s = { ...this.readState(), ...patch };
      fs.mkdirSync(this.cfg.stateDir, { recursive: true });
      fs.writeFileSync(this.cfg.stateFile, JSON.stringify(s));
    } catch {}
  }

  async ensureUp() {
    if (this.cfg.mode === "user") {
      if (!(await findUserBrowser(this.cfg.userDataDir))) throw new Error(USER_MODE_HELP);
      return null;
    }
    if (await this.version()) return null;
    if (!this.cfg.autolaunch) throw new Error(`Chrome is not running on ${this.cfg.base}. Start it with: browsectl launch`);
    return (await this.launch({ headless: this.cfg.headless })).text;
  }

  async newTarget(url) {
    return this.browserCall(async (c) => {
      const { targetId } = await c.send("Target.createTarget", { url });
      await c.send("Target.activateTarget", { targetId }).catch(() => {});
      return targetId;
    });
  }

  async currentPage() {
    const ps = await this.pages();
    const st = this.readState();
    let p = ps.find((t) => t.id === st.current);
    if (!p && this.cfg.mode === "user") {
      // Never wander into one of the user's own tabs implicitly.
      const mine = ps.filter((t) => (st.opened || []).includes(t.id));
      p = mine[mine.length - 1];
      if (!p) throw new Error("no agent tab open in your browser yet. Use `open <url>` for a new tab, or `tabs` then `tab <n>` to work in an existing one.");
    }
    if (!p) p = ps.find((t) => t.url && t.url !== "about:blank") || ps[0];
    if (!p) p = { id: await this.newTarget("about:blank"), url: "about:blank", title: "" };
    if (p.id !== st.current) this.writeState({ current: p.id });
    return p;
  }

  /** Attach to the current tab, auto-handling JS dialogs (which would otherwise freeze the page). */
  async withPage(fn) {
    const p = await this.currentPage();
    const conn = await this.connectBrowser();
    let sessionId;
    try {
      ({ sessionId } = await conn.send("Target.attachToTarget", { targetId: p.id, flatten: true }));
      const cdp = conn.session(sessionId);
      const notes = [];
      cdp.on("Page.javascriptDialogOpening", (d) => {
        const policy = this.cfg.dialog;
        const accept = policy === "accept" ? true : policy === "dismiss" ? false : d.type === "alert" || d.type === "beforeunload";
        cdp.send("Page.handleJavaScriptDialog", { accept }, 5000).catch(() => {});
        notes.push(`dialog ${d.type}: "${String(d.message).slice(0, 200)}" → ${accept ? "accepted" : "dismissed"} (set BROWSER_DIALOG=accept|dismiss to change)`);
      });
      await cdp.send("Page.enable");
      await cdp.send("Runtime.runIfWaitingForDebugger").catch(() => {});
      const out = await fn(cdp, p);
      if (notes.length) out.text = `${out.text}\n${notes.join("\n")}`;
      return out;
    } finally {
      if (sessionId) await conn.send("Target.detachFromTarget", { sessionId }, 3000).catch(() => {});
      conn.close();
    }
  }

  async evaluate(cdp, expression, timeout = 30000) {
    const r = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true }, timeout);
    if (r.exceptionDetails) {
      const ex = r.exceptionDetails.exception;
      throw new Error((ex && (ex.description || ex.value)) || r.exceptionDetails.text || "JavaScript error");
    }
    return r.result ? r.result.value : undefined;
  }

  async pageInfo(cdp) {
    try { return await this.evaluate(cdp, "({title: document.title, url: location.href})", 5000); }
    catch { return { title: "", url: "" }; }
  }

  /** Run `action`, then wait for any navigation it triggered to finish loading. */
  async settle(cdp, action, { timeout = 15000, expectNav = false } = {}) {
    let started = expectNav;
    const offs = [
      cdp.on("Page.frameStartedLoading", () => { started = true; }),
      cdp.on("Page.frameRequestedNavigation", () => { started = true; }),
    ];
    const loaded = cdp.waitFor("Page.loadEventFired", null, timeout);
    try {
      const result = await action();
      await sleep(expectNav ? 0 : 350);
      if (started) await loaded; else loaded.cancel();
      return result;
    } finally { offs.forEach((f) => f()); loaded.cancel(); }
  }

  normalizeUrl(url) {
    url = String(url || "").trim();
    if (!url) return "about:blank";
    if (/^(about|data|file|chrome|view-source|javascript):/i.test(url) || /^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return url;
    if (/^(localhost|127\.|0\.0\.0\.0|\[::1\])/i.test(url)) return "http://" + url;
    if (!/\s/.test(url) && /\.[a-z]{2,}(?:[:/?#]|$)/i.test(url)) return "https://" + url;
    return "https://duckduckgo.com/?q=" + encodeURIComponent(url); // not a URL: search it
  }

  /* ------------------------------ commands ------------------------------- */

  async launch({ headless = false } = {}) {
    if (this.cfg.mode === "user") {
      const conn = await this.ensureBroker();
      const v = await conn.send("Browser.getVersion").finally(() => conn.close());
      return { text: `user mode: attached to your running browser (${v.product}); nothing to launch` };
    }
    const v = await this.version();
    if (v) return { text: `Chrome already listening on ${this.cfg.base} (${v.Browser})` };
    const bin = findChrome();
    if (!bin) throw new Error("no Chrome/Chromium found. Install one, or set CHROME_BIN=/path/to/chrome");
    const prof = path.resolve(this.cfg.profileDir);
    if (DEFAULT_PROFILE_DIRS.includes(prof)) {
      throw new Error(`Chrome refuses remote debugging on its default profile (${prof}). Copy it elsewhere (e.g. cp -r ${prof} ~/.local/share/reach/chrome-profile) and point BROWSER_PROFILE_DIR there.`);
    }
    fs.mkdirSync(prof, { recursive: true });
    fs.mkdirSync(this.cfg.stateDir, { recursive: true });
    const args = [
      `--remote-debugging-port=${this.cfg.port}`,
      "--remote-debugging-address=127.0.0.1",
      `--user-data-dir=${prof}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-features=Translate,MediaRouter,OptimizationHints",
      "--disable-search-engine-choice-screen",
      "--window-size=1280,900",
    ];
    if (headless) args.push("--headless=new");
    if (process.platform === "linux" && process.env.WAYLAND_DISPLAY && !headless) args.push("--ozone-platform-hint=auto");
    args.push("about:blank");

    const logFile = path.join(this.cfg.stateDir, `chrome-${this.cfg.port}.log`);
    const log = fs.openSync(logFile, "a");
    const child = spawn(bin, args, { detached: true, stdio: ["ignore", log, log] });
    let exited = null;
    child.on("error", (e) => { exited = e.message; });
    child.on("exit", (code) => { exited = exited || `exited with code ${code}`; });
    child.unref();
    fs.closeSync(log);

    for (let i = 0; i < 100; i++) {
      await sleep(150);
      const ver = await this.version();
      if (ver) {
        this.writeState({ current: null, opened: [] });
        return { text: `Chrome launched (${headless ? "headless" : "headful"}) on ${this.cfg.base}\nbrowser: ${ver.Browser}\nprofile: ${prof}` };
      }
      if (exited) break;
    }
    let tail = "";
    try { tail = fs.readFileSync(logFile, "utf8").trim().split("\n").slice(-8).join("\n"); } catch {}
    throw new Error(`Chrome (${bin}) did not open the debugging port${exited ? ` — ${exited}` : ""}.\n` +
      `Is another Chrome already using profile ${prof}? Log: ${logFile}${tail ? `\n${tail}` : ""}`);
  }

  async status() {
    if (this.cfg.mode === "user") {
      const u = await findUserBrowser(this.cfg.userDataDir);
      if (!u) return { text: `mode: user — ${USER_MODE_HELP}` };
      const conn = await this.ensureBroker();
      const v = await conn.send("Browser.getVersion").finally(() => conn.close());
      return { text: `mode: user — attached to your browser ${v.product} (${u.dir})\n${(await this.tabs()).text}` };
    }
    const v = await this.version();
    if (!v) return { text: `mode: managed — down (nothing on ${this.cfg.base}; starts on first use, or: browsectl launch)` };
    return { text: `mode: managed — up on ${this.cfg.base}, ${v.Browser}\n${(await this.tabs()).text}` };
  }

  async open(url, { newTab = true, timeout = 30000 } = {}) {
    const pre = await this.ensureUp();
    url = this.normalizeUrl(url);
    if (newTab) {
      const id = await this.newTarget(url);
      const st = this.readState();
      this.writeState({ current: id, opened: [...(st.opened || []), id].slice(-200) });
    }
    let slow = false;
    const out = await this.withPage(async (cdp) => {
      if (newTab) {
        // The tab started loading before we attached; wait until the document is complete.
        const deadline = Date.now() + timeout;
        for (;;) {
          const st = await this.evaluate(cdp, "({rs: document.readyState, href: location.href})", 5000).catch(() => ({}));
          if (st.rs === "complete" && (st.href !== "about:blank" || url === "about:blank")) break;
          if (Date.now() > deadline) { slow = true; break; }
          await sleep(150);
        }
      } else {
        await this.settle(cdp, async () => {
          const r = await cdp.send("Page.navigate", { url });
          if (r.errorText) throw new Error(`navigation to ${url} failed: ${r.errorText}`);
        }, { timeout, expectNav: true });
      }
      const info = await this.pageInfo(cdp);
      if (info.url.startsWith("chrome-error://")) {
        const reason = await this.evaluate(cdp, "(document.querySelector('.error-code')||{}).textContent||''", 3000).catch(() => "");
        throw new Error(`could not load ${url}${reason ? ` (${reason.trim()})` : ""} — is the site/server up?`);
      }
      if (slow) return { text: `${url} is still loading after ${timeout / 1000}s (now at ${info.url}); try: wait <text>, then snapshot` };
      return { text: `opened ${info.url}\ntitle: ${info.title}\nnext: snapshot` };
    });
    if (pre) out.text = `${pre}\n${out.text}`;
    return out;
  }

  async snapshot({ maxElements = 250, maxText = 4000 } = {}) {
    await this.ensureUp();
    return this.withPage(async (cdp) => {
      const d = await this.evaluate(cdp, P.call(P.snapshot, { maxElements, maxText }));
      const lines = [`# ${d.title || "(untitled)"}`, d.url];
      if (d.scroll.max > 0) lines.push(`scroll: ${d.scroll.y}/${d.scroll.max}px`);
      if (maxText > 0) lines.push("", "## Text", d.text || "(no text)");
      lines.push("", "## Elements (act with: click <ref> | type <ref> <text> | select <ref> <option>)");
      for (const it of d.items) {
        let s = `[${it.ref}] ${it.role}`;
        if (it.name) s += ` "${it.name}"`;
        if (it.value !== undefined && it.value !== "") s += ` value="${it.value}"`;
        if (it.options) s += ` options=[${it.options.join(" | ")}]`;
        if (it.href) s += ` -> ${it.href}`;
        if (it.state) s += ` (${it.state.join(", ")})`;
        lines.push(s);
      }
      if (!d.items.length) lines.push("(no interactive elements)");
      if (d.total > d.items.length) lines.push(`… ${d.total - d.items.length} more elements not shown (raise --max, or scroll and re-snapshot)`);
      return { text: lines.join("\n") };
    });
  }

  async mouseClick(cdp, x, y, { button = "left", clickCount = 1 } = {}) {
    const buttons = button === "right" ? 2 : 1;
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    for (let n = 1; n <= clickCount; n++) {
      await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount: n, buttons });
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount: n, buttons: 0 });
    }
  }

  async click(ref, { double = false, right = false } = {}) {
    ref = parseRef(ref);
    await this.ensureUp();
    return this.withPage(async (cdp) => {
      const before = await this.pageInfo(cdp);
      const loc = await this.evaluate(cdp, P.call(P.locate, ref));
      if (loc.error) throw new Error(loc.error);
      let how = "";
      await this.settle(cdp, async () => {
        if (loc.hit) {
          await this.mouseClick(cdp, loc.x, loc.y, { button: right ? "right" : "left", clickCount: double ? 2 : 1 });
        } else {
          await this.evaluate(cdp, P.call(P.jsClick, ref));
          how = loc.cover ? ` (covered by ${loc.cover}; used a synthetic click — an overlay/cookie banner may need closing first)` : " (synthetic click)";
        }
      });
      const after = await this.pageInfo(cdp);
      let text = `clicked [${ref}] ${loc.desc}${loc.disabled ? " (element is disabled)" : ""}${how}`;
      if (after.url !== before.url) text += `\nnavigated to ${after.url}\ntitle: ${after.title}`;
      return { text: `${text}\nnext: snapshot` };
    });
  }

  async hover(ref) {
    ref = parseRef(ref);
    await this.ensureUp();
    return this.withPage(async (cdp) => {
      const loc = await this.evaluate(cdp, P.call(P.locate, ref));
      if (loc.error) throw new Error(loc.error);
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: loc.x, y: loc.y });
      return { text: `hovering [${ref}] ${loc.desc}` };
    });
  }

  async type(ref, value, { submit = false, append = false } = {}) {
    ref = parseRef(ref);
    value = String(value ?? "");
    await this.ensureUp();
    return this.withPage(async (cdp) => {
      const prep = await this.evaluate(cdp, P.call(P.prepareType, ref, append));
      if (prep.error) throw new Error(prep.error);
      if (!prep.focused) {
        // Some widgets only take focus from a real click.
        const loc = await this.evaluate(cdp, P.call(P.locate, ref));
        if (!loc.error && loc.hit) await this.mouseClick(cdp, loc.x, loc.y);
      }
      if (value) await cdp.send("Input.insertText", { text: value });
      const now = await this.evaluate(cdp, P.call(P.readValue, ref));
      let text = `typed into [${ref}] ${prep.tag}; value is now "${now ?? ""}"`;
      if (submit) {
        const before = await this.pageInfo(cdp);
        await this.settle(cdp, () => this.pressKeys(cdp, "Enter"));
        const after = await this.pageInfo(cdp);
        text += "\npressed Enter";
        if (after.url !== before.url) text += `\nnavigated to ${after.url}\ntitle: ${after.title}`;
      }
      return { text: `${text}\nnext: snapshot` };
    });
  }

  async select(ref, values) {
    ref = parseRef(ref);
    if (!values.length) throw new Error("usage: select <ref> <option> [option…]");
    await this.ensureUp();
    return this.withPage(async (cdp) => {
      const r = await this.evaluate(cdp, P.call(P.selectOption, ref, values));
      if (r.error) throw new Error(r.error);
      return { text: `selected ${r.selected.map((s) => `"${s}"`).join(", ")} in [${ref}]` };
    });
  }

  async pressKeys(cdp, combo) {
    const k = parseKey(combo);
    const base = { modifiers: k.modifiers, key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk };
    await cdp.send("Input.dispatchKeyEvent", { ...base, type: k.text ? "keyDown" : "rawKeyDown", text: k.text, unmodifiedText: k.text, commands: k.commands });
    await cdp.send("Input.dispatchKeyEvent", { ...base, type: "keyUp" });
  }

  async press(combo) {
    await this.ensureUp();
    return this.withPage(async (cdp) => {
      const before = await this.pageInfo(cdp);
      await this.settle(cdp, () => this.pressKeys(cdp, combo));
      const after = await this.pageInfo(cdp);
      let text = `pressed ${combo}`;
      if (after.url !== before.url) text += `\nnavigated to ${after.url}\ntitle: ${after.title}`;
      return { text };
    });
  }

  async scroll(target = "down", amount) {
    await this.ensureUp();
    return this.withPage(async (cdp) => {
      if (/^\d+$/.test(String(target))) {
        const loc = await this.evaluate(cdp, P.call(P.locate, Number(target)));
        if (loc.error) throw new Error(loc.error);
        const s = await this.evaluate(cdp, P.call(P.scrollState));
        return { text: `scrolled [${target}] ${loc.desc} into view (page at ${s.y}/${s.max}px)` };
      }
      const dir = String(target).toLowerCase();
      if (dir === "top" || dir === "bottom") {
        await this.evaluate(cdp, `window.scrollTo(0, ${dir === "top" ? 0 : "document.documentElement.scrollHeight"})`);
      } else {
        const { cssVisualViewport: vv } = await cdp.send("Page.getLayoutMetrics");
        const px = Number(amount) || Math.round(vv.clientHeight * 0.8);
        const dy = dir === "up" ? -px : dir === "down" ? px : 0;
        const dx = dir === "left" ? -px : dir === "right" ? px : 0;
        if (!dx && !dy) throw new Error("scroll direction must be up|down|left|right|top|bottom or an element ref");
        // A real wheel event scrolls whatever is under the pointer, including SPA inner panes.
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: vv.clientWidth / 2, y: vv.clientHeight / 2, deltaX: dx, deltaY: dy });
      }
      await sleep(250);
      const s = await this.evaluate(cdp, P.call(P.scrollState));
      return { text: `scrolled ${dir}; page at ${s.y}/${s.max}px${s.max && s.y >= s.max ? " (bottom)" : ""}` };
    });
  }

  async wait({ text, selector, gone = false, ms, timeout = 10000 } = {}) {
    if (ms) { await sleep(Number(ms)); return { text: `waited ${ms}ms` }; }
    await this.ensureUp();
    return this.withPage(async (cdp) => {
      const cond = { text: text ?? null, selector: selector || null, gone };
      const what = selector ? `selector ${selector}` : text != null ? `text "${text}"` : "page load";
      const deadline = Date.now() + Number(timeout);
      while (true) {
        const r = await this.evaluate(cdp, P.call(P.waitCheck, cond), 5000).catch(() => ({ met: false }));
        if (r.error) throw new Error(r.error);
        if (r.met) return { text: `${gone ? "gone" : "found"}: ${what}` };
        if (Date.now() > deadline) throw new Error(`timed out after ${timeout}ms waiting for ${what}${gone ? " to disappear" : ""}`);
        await sleep(250);
      }
    });
  }

  async text({ max = 0 } = {}) {
    await this.ensureUp();
    return this.withPage(async (cdp) => {
      let t = (await this.evaluate(cdp, "document.body ? document.body.innerText : ''")) || "";
      if (max > 0 && t.length > max) t = t.slice(0, max) + `\n… (${t.length - max} more chars)`;
      return { text: t || "(empty page)" };
    });
  }

  async html({ selector, max = 200000 } = {}) {
    await this.ensureUp();
    return this.withPage(async (cdp) => {
      const expr = selector
        ? `(() => { const e = document.querySelector(${JSON.stringify(selector)}); return e ? e.outerHTML : null; })()`
        : "document.documentElement ? document.documentElement.outerHTML : ''";
      let h = await this.evaluate(cdp, expr);
      if (h === null) throw new Error(`no element matches ${selector}`);
      if (max > 0 && h.length > max) h = h.slice(0, max) + `\n<!-- truncated: ${h.length - max} more chars -->`;
      return { text: h };
    });
  }

  async eval(code) {
    if (!code || !code.trim()) throw new Error("usage: eval <javascript>");
    await this.ensureUp();
    return this.withPage(async (cdp) => {
      const v = await this.evaluate(cdp, code);
      return { text: v === undefined ? "undefined" : typeof v === "string" ? v : JSON.stringify(v, null, 2) };
    });
  }

  async screenshot({ file, full = false, ref, format = "png", quality } = {}) {
    await this.ensureUp();
    return this.withPage(async (cdp) => {
      await cdp.send("Page.bringToFront").catch(() => {}); // background tabs do not paint
      const params = { format, captureBeyondViewport: false };
      if (format === "jpeg") params.quality = quality || 80;
      if (ref !== undefined && ref !== null && ref !== "") {
        const box = await this.evaluate(cdp, P.call(P.elementBox, parseRef(ref)));
        if (!box) throw new Error(`no element with ref ${ref}; run snapshot again`);
        params.clip = { ...box, scale: 1 };
        params.captureBeyondViewport = true;
      } else if (full) {
        const m = await cdp.send("Page.getLayoutMetrics");
        const size = m.cssContentSize || m.contentSize;
        params.clip = { x: 0, y: 0, width: size.width, height: Math.min(size.height, 16000), scale: 1 };
        params.captureBeyondViewport = true;
      }
      const r = await cdp.send("Page.captureScreenshot", params, 60000);
      const out = file ? path.resolve(file) : path.join(os.tmpdir(), `browsectl-${Date.now()}.${format === "jpeg" ? "jpg" : "png"}`);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, Buffer.from(r.data, "base64"));
      return { text: out, file: out, image: { data: r.data, mimeType: format === "jpeg" ? "image/jpeg" : "image/png" } };
    });
  }

  async tabs() {
    await this.ensureUp();
    const ps = await this.pages();
    const st = this.readState();
    const opened = new Set(st.opened || []);
    if (!ps.length) return { text: "(no tabs)" };
    return { text: ps.map((p, i) => `${p.id === st.current ? "*" : " "} ${i}: ${p.title || "(untitled)"} — ${p.url}${opened.has(p.id) ? "  [agent]" : ""}`).join("\n") };
  }

  async resolveTab(which) {
    const ps = await this.pages();
    if (which === undefined || which === null || which === "") {
      const st = this.readState();
      return ps.find((t) => t.id === st.current);
    }
    const s = String(which);
    const t = /^\d+$/.test(s) && Number(s) < ps.length ? ps[Number(s)] : ps.find((p) => p.id === s || p.id.startsWith(s));
    if (!t) throw new Error(`no tab ${s}; see: browsectl tabs`);
    return t;
  }

  async switchTab(which) {
    await this.ensureUp();
    const t = await this.resolveTab(which);
    if (!t) throw new Error("usage: tab <n> (see: browsectl tabs)");
    await this.browserCall((c) => c.send("Target.activateTarget", { targetId: t.id })).catch(() => {});
    this.writeState({ current: t.id });
    return { text: `switched to: ${t.title || "(untitled)"} — ${t.url}` };
  }

  async closeTab(which, { force = false } = {}) {
    await this.ensureUp();
    const t = await this.resolveTab(which);
    if (!t) throw new Error("no tab to close");
    const st = this.readState();
    if (!force && !(st.opened || []).includes(t.id)) {
      throw new Error(`refusing to close "${t.title || t.url}" — it was not opened by the agent. Use --force if the user asked for it.`);
    }
    await this.browserCall((c) => c.send("Target.closeTarget", { targetId: t.id }));
    this.writeState({ current: st.current === t.id ? null : st.current, opened: (st.opened || []).filter((x) => x !== t.id) });
    return { text: `closed: ${t.title || "(untitled)"} — ${t.url}` };
  }

  async history(kind) {
    await this.ensureUp();
    return this.withPage(async (cdp) => {
      await this.settle(cdp, async () => {
        if (kind === "reload") return cdp.send("Page.reload", {});
        const { currentIndex, entries } = await cdp.send("Page.getNavigationHistory");
        const idx = currentIndex + (kind === "back" ? -1 : 1);
        if (idx < 0 || idx >= entries.length) throw new Error(`cannot go ${kind}: no history entry`);
        await cdp.send("Page.navigateToHistoryEntry", { entryId: entries[idx].id });
      }, { expectNav: true });
      const info = await this.pageInfo(cdp);
      return { text: `${kind} → ${info.url}\ntitle: ${info.title}` };
    });
  }

  async close() {
    if (this.cfg.mode === "user") {
      // Never quit the user's browser: just drop our connection.
      const u = await findUserBrowser(this.cfg.userDataDir);
      let stopped = false;
      if (u) {
        try { const pid = Number(fs.readFileSync(this.brokerPaths(u.port).pid, "utf8")); process.kill(pid, "SIGTERM"); stopped = true; } catch {}
      }
      return { text: stopped ? "disconnected from your browser (it stays open; the next command asks for approval again)" : "not connected" };
    }
    const v = await this.version();
    if (!v) return { text: "Chrome is not running" };
    try {
      const cdp = new CDP(v.webSocketDebuggerUrl);
      await cdp.connect();
      await cdp.send("Browser.close", {}, 5000).catch(() => {});
      cdp.close();
    } catch {}
    for (let i = 0; i < 30 && (await portOpen(this.cfg.port, 200)); i++) await sleep(100);
    this.writeState({ current: null, opened: [] });
    return { text: "Chrome closed" };
  }

  /** Persist which browser agents use: "user" (your running browser) or "managed" (separate profile). */
  use(mode, { userDataDir } = {}) {
    if (mode !== "user" && mode !== "managed") throw new Error("usage: use user|managed");
    let settings = {};
    try { settings = JSON.parse(fs.readFileSync(this.cfg.settingsFile, "utf8")); } catch {}
    settings.browserMode = mode;
    if (userDataDir) settings.userDataDir = path.resolve(userDataDir);
    fs.mkdirSync(path.dirname(this.cfg.settingsFile), { recursive: true });
    fs.writeFileSync(this.cfg.settingsFile, JSON.stringify(settings, null, 2) + "\n");
    return {
      text: mode === "user"
        ? "agents now use YOUR running browser (your logins). Keep chrome://inspect/#remote-debugging enabled; approve the prompt once per browser session."
        : "agents now use the separate automation browser (own profile).",
    };
  }
}

function parseRef(ref) {
  const s = String(ref ?? "").replace(/^\[|\]$/g, "").trim();
  if (!/^\d+$/.test(s)) throw new Error(`expected an element ref number from snapshot, got "${ref}"`);
  return Number(s);
}

const NAMED_KEYS = {
  enter: ["Enter", "Enter", 13, "\r"], tab: ["Tab", "Tab", 9], escape: ["Escape", "Escape", 27], esc: ["Escape", "Escape", 27],
  backspace: ["Backspace", "Backspace", 8], delete: ["Delete", "Delete", 46], space: [" ", "Space", 32, " "],
  arrowup: ["ArrowUp", "ArrowUp", 38], arrowdown: ["ArrowDown", "ArrowDown", 40], arrowleft: ["ArrowLeft", "ArrowLeft", 37], arrowright: ["ArrowRight", "ArrowRight", 39],
  up: ["ArrowUp", "ArrowUp", 38], down: ["ArrowDown", "ArrowDown", 40], left: ["ArrowLeft", "ArrowLeft", 37], right: ["ArrowRight", "ArrowRight", 39],
  home: ["Home", "Home", 36], end: ["End", "End", 35], pageup: ["PageUp", "PageUp", 33], pagedown: ["PageDown", "PageDown", 34], insert: ["Insert", "Insert", 45],
};
for (let i = 1; i <= 12; i++) NAMED_KEYS[`f${i}`] = [`F${i}`, `F${i}`, 111 + i];
const MODS = { alt: 1, option: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, command: 4, super: 4, shift: 8 };
const EDIT_COMMANDS = { a: "selectAll", c: "copy", v: "paste", x: "cut", z: "undo", y: "redo" };

function parseKey(combo) {
  const parts = String(combo || "Enter").split("+").map((s) => s.trim()).filter(Boolean);
  let modifiers = 0;
  const keyName = parts.pop() || "Enter";
  for (const m of parts) {
    const bit = MODS[m.toLowerCase()];
    if (!bit) throw new Error(`unknown modifier "${m}" (use Control, Shift, Alt, Meta)`);
    modifiers |= bit;
  }
  const named = NAMED_KEYS[keyName.toLowerCase()];
  let key, code, vk, text;
  if (named) {
    [key, code, vk, text] = named;
  } else if ([...keyName].length === 1) {
    const ch = keyName;
    const up = ch.toUpperCase();
    key = modifiers & 8 ? up : ch;
    code = /[a-z]/i.test(ch) ? `Key${up}` : /\d/.test(ch) ? `Digit${ch}` : "";
    vk = /[a-z0-9]/i.test(ch) ? up.charCodeAt(0) : 0;
    text = key;
  } else {
    throw new Error(`unknown key "${keyName}"`);
  }
  if (modifiers & (1 | 2 | 4)) text = undefined; // shortcuts produce no text
  const commands = (modifiers & 2 || modifiers & 4) && EDIT_COMMANDS[keyName.toLowerCase()] ? [EDIT_COMMANDS[keyName.toLowerCase()]] : undefined;
  return { key, code, vk, text, modifiers, commands };
}

module.exports = { Browser, config, findChrome, findUserBrowser, parseKey, parseRef };
