#!/usr/bin/env node
/*
 * browsectl — part of opencode-reach.
 * Drive a real Chrome over the DevTools Protocol from the shell (or as an MCP
 * server with `browsectl mcp`). Dependency-free: Node 22+ built-ins only.
 */
"use strict";

const { Browser } = require("../lib/browser");
const PKG = require("../package.json");

const VALUE_FLAGS = new Set(["timeout", "max", "max-text", "selector", "ref", "format", "quality", "out", "profile"]);

function parseArgs(argv) {
  const pos = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { pos.push(...argv.slice(i + 1)); break; }
    if (a.startsWith("--") && a.length > 2) {
      const eq = a.indexOf("=");
      const key = eq > 0 ? a.slice(2, eq) : a.slice(2);
      if (eq > 0) flags[key] = a.slice(eq + 1);
      else if (VALUE_FLAGS.has(key) && i + 1 < argv.length) flags[key] = argv[++i];
      else flags[key] = true;
    } else pos.push(a);
  }
  return { pos, flags };
}

const num = (v, d) => (v === undefined || v === true ? d : Number(v));

const HELP = `browsectl v${PKG.version} — control a real Chrome from the shell

Usage: browsectl <command> [args] [--flags]

  use user|managed               user = YOUR running browser with your logins
                                 (enable chrome://inspect/#remote-debugging once);
                                 managed = separate automation profile (default)
  launch [--headless]            start the automation Chrome (managed mode)
  status                         is Chrome up? lists tabs
  open <url|search> [--here]     open in a NEW tab (alias: newtab); --here = current tab
  goto <url>                     navigate the CURRENT tab
  snapshot [--max N] [--max-text N]   title, text, interactive elements with [ref]s
  click <ref> [--double|--right] click an element (real mouse events)
  type <ref> <text> [--enter] [--append]   fill a field (replaces text by default)
  select <ref> <option…>         choose option(s) in a <select>
  press <key>                    Enter, Escape, Tab, ArrowDown, Control+a, …
  hover <ref>                    move the mouse over an element
  scroll [up|down|top|bottom|<ref>] [px]
  wait <text> | --selector <css> [--gone] [--timeout ms] | wait <ms>
  text [--max N]                 visible text of the page
  html [--selector css]          page (or element) HTML
  eval <js>                      run JavaScript; prints the result ("-" reads stdin)
  screenshot [file] [--full] [--ref N] [--format jpeg]
  tabs | tab <n|id> | closetab [n|id] [--force]
  back | forward | reload
  close                          quit the automation Chrome (user mode: just disconnect)
  mcp                            run as an MCP server on stdio

Loop: open <url> → snapshot → click/type → snapshot …
Env: BROWSER_MODE=user|managed BROWSER_CDP_PORT (9333) BROWSER_PROFILE_DIR CHROME_BIN BROWSER_HEADLESS=1
     BROWSER_AUTOLAUNCH=0 BROWSER_DIALOG=auto|accept|dismiss`;

async function readStdin() {
  let s = "";
  for await (const chunk of process.stdin) s += chunk;
  return s;
}

async function run(argv) {
  const [cmd, ...rest] = argv;
  const { pos, flags } = parseArgs(rest);
  const b = new Browser();
  switch (cmd) {
    case "launch": return b.launch({ headless: !!flags.headless || b.cfg.headless });
    case "status": return b.status();
    case "open":
    case "newtab": return b.open(pos.join(" ") || "about:blank", { newTab: !flags.here && !flags.current, timeout: num(flags.timeout, 30000) });
    case "goto":
    case "navigate": return b.open(pos.join(" ") || "about:blank", { newTab: !!flags.new, timeout: num(flags.timeout, 30000) });
    case "snapshot":
    case "snap": return b.snapshot({ maxElements: num(flags.max, flags.all ? 0 : 250), maxText: flags["no-text"] ? 0 : num(flags["max-text"], 4000) });
    case "click": return b.click(pos[0], { double: !!flags.double, right: !!flags.right });
    case "hover": return b.hover(pos[0]);
    case "type":
    case "fill": {
      const [ref, ...words] = pos;
      return b.type(ref, words.join(" "), { submit: !!(flags.enter || flags.submit), append: !!flags.append });
    }
    case "select": return b.select(pos[0], pos.slice(1));
    case "press":
    case "key": return b.press(pos[0] || "Enter");
    case "scroll": return b.scroll(pos[0] || "down", pos[1]);
    case "wait": {
      if (pos.length === 1 && /^\d+$/.test(pos[0]) && !flags.selector) return b.wait({ ms: Number(pos[0]) });
      return b.wait({ text: pos.length ? pos.join(" ") : undefined, selector: flags.selector, gone: !!flags.gone, timeout: num(flags.timeout, 10000) });
    }
    case "text": return b.text({ max: num(flags.max, 0) });
    case "html": return b.html({ selector: flags.selector || pos[0], max: num(flags.max, 200000) });
    case "eval":
    case "js": return b.eval(pos.length === 1 && pos[0] === "-" ? await readStdin() : pos.join(" "));
    case "screenshot":
    case "shot": return b.screenshot({ file: pos[0] || flags.out, full: !!flags.full, ref: flags.ref, format: flags.format === "jpeg" || flags.format === "jpg" ? "jpeg" : "png", quality: num(flags.quality, undefined) });
    case "tabs": return b.tabs();
    case "tab":
    case "switch": return b.switchTab(pos[0]);
    case "closetab": return b.closeTab(pos[0], { force: !!flags.force });
    case "back":
    case "forward":
    case "reload": return b.history(cmd);
    case "close":
    case "quit":
    case "disconnect": return b.close();
    case "use":
    case "mode": return pos[0] ? b.use(pos[0], { userDataDir: flags.profile }) : { text: `mode: ${b.cfg.mode}` };
    case "version":
    case "--version":
    case "-v": return { text: PKG.version };
    case undefined:
    case "help":
    case "--help":
    case "-h": return { text: HELP };
    default: {
      const e = new Error(`unknown command "${cmd}"\n\n${HELP}`);
      e.usage = true;
      throw e;
    }
  }
}

function main() {
  const argv = process.argv.slice(2);
  if (argv[0] === "mcp") {
    const { serve } = require("../lib/mcp");
    const { browserTools, BROWSER_INSTRUCTIONS } = require("../lib/browser-tools");
    return serve({ name: "reach-browser", version: PKG.version, instructions: BROWSER_INSTRUCTIONS, tools: browserTools() });
  }
  run(argv).then(
    (out) => { process.stdout.write((out && typeof out.text === "string" ? out.text : "ok") + "\n", () => process.exit(0)); },
    (e) => { process.stderr.write(`browsectl: ${e.message}\n`, () => process.exit(e.usage ? 2 : 1)); },
  );
}

if (require.main === module) main();
module.exports = { parseArgs, run };
