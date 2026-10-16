#!/usr/bin/env node
/*
 * reach — one install that gives an OpenCode agent eyes and hands.
 *
 *   browser  -> browsectl (Chrome over the DevTools Protocol)
 *   desktop  -> computer-use-linux (AT-SPI tree + screenshots + input)
 *
 * `reach install` drops the skills and wires the OpenCode MCP server.
 * `reach setup`   prepares the Linux desktop prerequisites.
 * `reach doctor`  reports the state of both halves.
 */
"use strict";

const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const HOME = os.homedir();
const PKG = require(path.join(__dirname, "..", "package.json"));
const VERSION = PKG.version;
const PKG_ROOT = path.join(__dirname, "..");

const SKILL_DIRS = [
  path.join(HOME, ".claude", "skills"), // OpenCode / Claude-compatible
  path.join(HOME, ".agents", "skills"), // shared (Pi, Codex, ...)
];
const OPENCODE_DIR = path.join(
  process.env.XDG_CONFIG_HOME || path.join(HOME, ".config"),
  "opencode",
);
const MCP_NAME = "cu";

const C = {
  b: (s) => `\x1b[1m${s}\x1b[0m`,
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  g: (s) => `\x1b[32m${s}\x1b[0m`,
  y: (s) => `\x1b[33m${s}\x1b[0m`,
  r: (s) => `\x1b[31m${s}\x1b[0m`,
};

const args = process.argv.slice(2);
const cmd = args[0];
const flags = new Set(args.filter((a) => a.startsWith("--")));
const rest = args.slice(1);

function log(...a) {
  console.log(...a);
}
function which(bin) {
  const p = (process.env.PATH || "").split(path.delimiter);
  for (const dir of p) {
    if (!dir) continue;
    const f = path.join(dir, bin);
    try {
      fs.accessSync(f, fs.constants.X_OK);
      return f;
    } catch {}
  }
  return null;
}
function realpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

/* ------------------------------ JSON / JSONC ----------------------------- */

function stripJsonc(text) {
  let out = "";
  let inStr = false, esc = false, inLine = false, inBlock = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i], n = text[i + 1];
    if (inLine) { if (c === "\n") { inLine = false; out += c; } continue; }
    if (inBlock) { if (c === "*" && n === "/") { inBlock = false; i++; } continue; }
    if (inStr) {
      out += c;
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === "/" && n === "/") { inLine = true; i++; continue; }
    if (c === "/" && n === "*") { inBlock = true; i++; continue; }
    out += c;
  }
  return out.replace(/,(\s*[}\]])/g, "$1"); // trailing commas
}

function readJsonc(file) {
  const text = fs.readFileSync(file, "utf8");
  try {
    return JSON.parse(text);
  } catch {
    return JSON.parse(stripJsonc(text));
  }
}

function opencodeConfigPath() {
  for (const name of ["opencode.json", "opencode.jsonc"]) {
    const f = path.join(OPENCODE_DIR, name);
    if (fs.existsSync(f)) return f;
  }
  return path.join(OPENCODE_DIR, "opencode.json");
}

/* ------------------------------- install --------------------------------- */

function installSkill(skillName, dir, dryRun) {
  const from = path.join(PKG_ROOT, "skills", skillName);
  const to = path.join(dir, skillName);
  if (!fs.existsSync(from)) return { skillName, to, ok: false, reason: "not bundled" };
  if (dryRun) return { skillName, to, ok: true, reason: "would install" };
  fs.mkdirSync(dir, { recursive: true });
  fs.cpSync(from, to, { recursive: true });
  return { skillName, to, ok: true, reason: "installed" };
}

/* Find the skill that @agent-sh/computer-use-linux ships, if it is installed. */
function findDesktopSkill() {
  const bin = which("computer-use-linux");
  const roots = [];
  if (bin) {
    let r = realpath(bin);
    // .../@agent-sh/computer-use-linux/npm/bin/<file> -> package root
    const m = r.match(/(.*\/@agent-sh\/computer-use-linux)\//);
    if (m) roots.push(m[1]);
  }
  const gr = spawnSync("npm", ["root", "-g"], { encoding: "utf8" });
  if (gr.status === 0) roots.push(path.join(gr.stdout.trim(), "@agent-sh", "computer-use-linux"));
  for (const r of roots) {
    const s = path.join(r, "skills", "computer-use-linux");
    if (fs.existsSync(path.join(s, "SKILL.md"))) return s;
  }
  return null;
}

function wireOpencode(dryRun) {
  const cu = which("computer-use-linux");
  if (!cu) return { ok: false, reason: "computer-use-linux not found on PATH" };
  const cfgPath = opencodeConfigPath();
  let cfg = {};
  if (fs.existsSync(cfgPath)) {
    try {
      cfg = readJsonc(cfgPath);
    } catch (e) {
      return { ok: false, reason: `could not parse ${cfgPath}: ${e.message}` };
    }
  } else if (!fs.existsSync(OPENCODE_DIR)) {
    return { ok: false, reason: "no OpenCode config directory found" };
  }
  cfg.mcp = cfg.mcp || {};
  cfg.mcp.servers = cfg.mcp.servers || {};
  cfg.mcp.servers[MCP_NAME] = {
    type: "local",
    command: [cu, "mcp"],
    environment: { COMPUTER_USE_LINUX_PERSIST_REMOTE_DESKTOP: "1" },
    codemode: false,
  };
  if (dryRun) return { ok: true, reason: `would write ${cfgPath}`, path: cfgPath };
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
  return { ok: true, reason: `wired into ${cfgPath}`, path: cfgPath };
}

function doInstall() {
  const dryRun = flags.has("--dry-run");
  log(C.b(`\nreach install${dryRun ? " (dry run)" : ""}\n`));
  let done = 0, skipped = 0;

  for (const dir of SKILL_DIRS) {
    const r = installSkill("browsectl", dir, dryRun);
    if (r.ok) { done++; log(`  ${C.g("✓")} browsectl skill → ${C.dim(r.to)}`); }
    else { skipped++; log(`  ${C.y("•")} browsectl skill → ${dir}: ${r.reason}`); }
  }

  const dskill = findDesktopSkill();
  if (dskill) {
    for (const dir of SKILL_DIRS) {
      if (dryRun) { log(`  ${C.g("✓")} computer-use-linux skill → ${C.dim(path.join(dir, "computer-use-linux"))}`); done++; continue; }
      fs.mkdirSync(dir, { recursive: true });
      fs.cpSync(dskill, path.join(dir, "computer-use-linux"), { recursive: true });
      done++;
      log(`  ${C.g("✓")} computer-use-linux skill → ${C.dim(path.join(dir, "computer-use-linux"))}`);
    }
  } else {
    log(`  ${C.y("•")} computer-use-linux not installed — skipping its skill`);
    log(`    ${C.dim("run: reach setup")}`);
  }

  const w = wireOpencode(dryRun);
  if (w.ok) { done++; log(`  ${C.g("✓")} OpenCode MCP server "${MCP_NAME}" ${C.dim(w.reason)}`); }
  else { skipped++; log(`  ${C.y("•")} OpenCode MCP wire-up skipped: ${w.reason}`); }

  log(`\n${done} step(s) done, ${skipped} skipped.`);
  if (!dryRun) {
    log(`\nNext:`);
    log(`  ${C.b("reach setup")}     prepare the Linux desktop (AT-SPI, GNOME extension, input)`);
    log(`  ${C.b("reach doctor")}    check both halves`);
    log(`  restart OpenCode so it loads the new MCP server + skills\n`);
  }
}

/* -------------------------------- setup ---------------------------------- */

function doSetup() {
  log(C.b("\nreach setup — Linux desktop prerequisites\n"));
  if (process.platform !== "linux") {
    log(`  ${C.y("•")} desktop control is Linux-only; skipping (browser still works).`);
    return;
  }
  let bin = which("computer-use-linux");
  if (!bin) {
    log(`  ${C.dim("installing @agent-sh/computer-use-linux …")}`);
    const r = spawnSync(
      "npm",
      ["install", "-g", "--allow-scripts=@agent-sh/computer-use-linux", "@agent-sh/computer-use-linux"],
      { stdio: "inherit" },
    );
    if (r.status !== 0) {
      log(`  ${C.r("✗")} npm install failed. Install it yourself, then re-run.`);
      return;
    }
    bin = which("computer-use-linux");
  }
  if (!bin) { log(`  ${C.r("✗")} computer-use-linux still not on PATH`); return; }
  log(`  ${C.g("✓")} computer-use-linux → ${C.dim(bin)}`);

  const run = (sub) => {
    log(`  ${C.dim(`running: computer-use-linux ${sub}`)}`);
    const r = spawnSync(bin, [sub], { stdio: "inherit" });
    if (r.status !== 0) log(`  ${C.y("•")} ${sub} returned ${r.status}`);
  };
  run("setup"); // enable AT-SPI
  run("setup-window-targeting"); // GNOME Shell extension (needs relogin)
  log(`\n  ${C.y("!")} If a GNOME Shell extension was just installed, ${C.b("log out and back in")}.`);
  log(`    Then: ${C.b("reach doctor")}\n`);
}

/* -------------------------------- doctor --------------------------------- */

function doDoctor() {
  log(C.b("\nreach doctor\n"));

  // Browser half
  const help = spawnSync(path.join(__dirname, "browsectl.js"), ["status"], { encoding: "utf8" });
  const up = (help.stdout || "").startsWith("up on");
  log(`${C.b("browser (browsectl)")}`);
  log(`  ${up ? C.g("✓") : C.y("•")} CDP ${up ? "up" : "down"} ${C.dim("— start with: browsectl launch")}`);
  log(`  ${C.dim("Chrome is driven over the DevTools Protocol; no MCP needed.")}`);

  // Desktop half
  log(`\n${C.b("desktop (computer-use-linux)")}`);
  const bin = which("computer-use-linux");
  if (!bin) {
    log(`  ${C.y("•")} not installed ${C.dim("— run: reach setup")}`);
  } else {
    const r = spawnSync(bin, ["doctor"], { encoding: "utf8" });
    try {
      const d = JSON.parse(r.stdout);
      const rd = d.readiness || {};
      const row = (k) => `${rd[k] ? C.g("✓") : C.y("•")} ${k.replace(/^can_/, "")}`;
      log(`  ${row("can_build_accessibility_tree")}`);
      log(`  ${row("can_query_windows")}`);
      log(`  ${row("can_send_development_input")}`);
      log(`  ${rd.can_capture_screenshots ? C.g("✓") : C.y("•")} capture screenshots ${C.dim("(verified on first capture)")}`);
      if (rd.blockers && rd.blockers.length) log(`  ${C.y("blockers:")} ${rd.blockers.join("; ")}`);
      if (rd.recommended_next_step) log(`  ${C.dim("next: " + rd.recommended_next_step)}`);
    } catch {
      log(`  ${C.y("•")} could not parse doctor output`);
    }
  }
  log("");
}

/* ------------------------------ passthrough ------------------------------ */

function passthrough(target, extra) {
  const bin = target === "browser" ? path.join(__dirname, "browsectl.js") : which("computer-use-linux");
  if (!bin) {
    console.error(`reach: ${target} backend not found`);
    process.exit(1);
  }
  const r = spawnSync(bin, extra, { stdio: "inherit" });
  process.exit(r.status === null ? 1 : r.status);
}

/* --------------------------------- help ---------------------------------- */

function help() {
  log(`${C.b("reach")} ${C.dim("v" + VERSION)} — give your agent eyes and hands

${C.b("Usage")}
  reach <command> [options]

${C.b("Commands")}
  install            drop skills + wire the OpenCode MCP server
                     --dry-run     show what would change
  setup              Linux desktop prerequisites (AT-SPI, GNOME extension, input)
  doctor             report the state of browser + desktop
  browser <args…>    run browsectl (launch, goto, snapshot, click, type, …)
  desktop <args…>    run computer-use-linux (doctor, screenshot, click, …)
  help               this text
  version            print version

${C.b("Quick start")}
  npm i -g opencode-reach
  reach setup && reach install
  # then, in OpenCode:  "open example.com and summarise it"

${C.b("Notes")}
  • Browser control needs Google Chrome/Chromium installed.
  • Desktop control is Linux-only and reuses @agent-sh/computer-use-linux (MIT).
  • Your real Chrome/desktop is never touched unless you opt in.
`);
}

switch (cmd) {
  case "install":
    doInstall();
    break;
  case "setup":
    doSetup();
    break;
  case "doctor":
    doDoctor();
    break;
  case "browser":
    passthrough("browser", rest);
    break;
  case "desktop":
    passthrough("desktop", rest);
    break;
  case "version":
  case "--version":
  case "-v":
    console.log(VERSION);
    break;
  case "help":
  case "--help":
  case "-h":
  case undefined:
    help();
    break;
  default:
    console.error(`reach: unknown command "${cmd}"\n`);
    help();
    process.exit(1);
}
