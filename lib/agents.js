"use strict";
/*
 * Wire reach into coding agents: copy skills and register the MCP servers.
 *
 * Every agent config points at the stable shim ~/.local/bin/reach
 * (`reach mcp browser` / `reach mcp desktop`), so upgrading Node or moving the
 * package only needs `reach install` again, never hand-editing six configs.
 */

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const HOME = os.homedir();
const XDG = process.env.XDG_CONFIG_HOME || path.join(HOME, ".config");
const MARKER = ".installed-by-reach";
const SERVER_NAMES = { browser: "reach-browser", desktop: "reach-desktop" };

function which(bin) {
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    const f = path.join(dir, bin);
    try { fs.accessSync(f, fs.constants.X_OK); if (fs.statSync(f).isFile()) return f; } catch {}
  }
  return null;
}
const exists = (p) => { try { fs.accessSync(p); return true; } catch { return false; } };

/* ------------------------------- JSON(C) -------------------------------- */

function stripJsonc(text) {
  let out = "", inStr = false, esc = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i], n = text[i + 1];
    if (inStr) {
      out += c;
      if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === "/" && n === "/") { while (i < text.length && text[i] !== "\n") i++; out += "\n"; continue; }
    if (c === "/" && n === "*") { i += 2; while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++; i++; continue; }
    out += c;
  }
  // Trailing commas, outside strings only.
  let res = "";
  inStr = false; esc = false;
  for (let i = 0; i < out.length; i++) {
    const c = out[i];
    if (inStr) { res += c; if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = true; res += c; continue; }
    if (c === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j++;
      if (out[j] === "}" || out[j] === "]") continue;
    }
    res += c;
  }
  return res;
}

function readJson(file) {
  if (!exists(file)) return {};
  const text = fs.readFileSync(file, "utf8");
  if (!text.trim()) return {};
  try { return JSON.parse(text); } catch { return JSON.parse(stripJsonc(text)); }
}

function writeJson(file, data, ctx) {
  const next = JSON.stringify(data, null, 2) + "\n";
  const prev = exists(file) ? fs.readFileSync(file, "utf8") : null;
  if (prev === next) return "unchanged";
  if (ctx.dryRun) return `would write ${file}`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (prev !== null) {
    const bak = `${file}.bak-reach-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}`;
    fs.writeFileSync(bak, prev);
    let strict = true;
    try { JSON.parse(prev); } catch { strict = false; }
    if (!strict) ctx.warn(`${file} had comments/trailing commas; they were not preserved (backup: ${bak})`);
  }
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, next);
  fs.renameSync(tmp, file);
  return `updated ${file}`;
}

/* --------------------------------- CLI ---------------------------------- */

function runCli(bin, args, ctx) {
  if (ctx.dryRun) return { ok: true, out: `would run: ${path.basename(bin)} ${args.join(" ")}` };
  const r = spawnSync(bin, args, { encoding: "utf8", timeout: 90000, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NO_COLOR: "1" } });
  return { ok: r.status === 0, out: `${r.stdout || ""}${r.stderr || ""}`.trim() || (r.error ? r.error.message : "") };
}

/* -------------------------------- agents -------------------------------- */

/* OpenCode 2.x reads `mcp.servers.<name>`; 1.x reads `mcp.<name>`. */
let ocMajor;
function opencodeMajor() {
  if (ocMajor !== undefined) return ocMajor;
  const bin = which("opencode");
  const r = bin ? spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 20000 }) : null;
  const m = r && /(\d+)\.\d+/.exec(`${r.stdout || ""}`);
  return (ocMajor = m ? Number(m[1]) : null);
}
const ocUsesServers = (c) => (c.mcp && c.mcp.servers && typeof c.mcp.servers === "object" && !c.mcp.servers.type) || (opencodeMajor() ?? 2) >= 2;
const ocBag = (c, create) => {
  if (ocUsesServers(c)) {
    if (create) { c.mcp = c.mcp || {}; c.mcp.servers = c.mcp.servers || {}; }
    return (c.mcp && c.mcp.servers) || {};
  }
  return create ? (c.mcp = c.mcp || {}) : c.mcp || {};
};

const jsonServer = {
  // codemode:false gives the model direct tools (small local models struggle with Code Mode);
  // OpenCode's default 5 s request timeout is too short for page loads.
  opencode: (s, c) => (ocUsesServers(c)
    ? { type: "local", command: [s.command, ...s.args], codemode: false, timeout: 120000 }
    : { type: "local", command: [s.command, ...s.args], enabled: true, codemode: false, timeout: 120000 }),
  cursor: (s) => ({ command: s.command, args: s.args }),
  crush: (s) => ({ type: "stdio", command: s.command, args: s.args }),
};

function jsonAdapter({ id, label, bin, dirs, configFile, key, shape, pre }) {
  return {
    id, label,
    detect: () => !!(bin.some(which) || dirs.some(exists)),
    configFile,
    skillDirs: () => [],
    isWired(name) {
      try { const c = readJson(configFile()); return !!(key(c)[name]); } catch { return false; }
    },
    wire(servers, ctx) {
      const file = configFile();
      let cfg;
      try { cfg = readJson(file); } catch (e) { return `cannot parse ${file}: ${e.message} — left untouched`; }
      if (pre) pre(cfg);
      const bag = key(cfg, true);
      for (const name of Object.values(SERVER_NAMES)) delete bag[name];
      for (const [name, s] of Object.entries(servers)) bag[name] = shape(s, cfg);
      return writeJson(file, cfg, ctx);
    },
    unwire(ctx) {
      const file = configFile();
      if (!exists(file)) return "nothing to do";
      let cfg;
      try { cfg = readJson(file); } catch (e) { return `cannot parse ${file}: ${e.message}`; }
      if (pre) pre(cfg);
      const bag = key(cfg);
      for (const name of Object.values(SERVER_NAMES)) delete bag[name];
      return writeJson(file, cfg, ctx);
    },
  };
}

function cliAdapter({ id, label, bin, dirs, addArgs, removeArgs, isWired }) {
  return {
    id, label,
    detect: () => !!(which(bin) || dirs.some(exists)),
    skillDirs: () => [],
    isWired,
    wire(servers, ctx) {
      const exe = which(bin);
      if (!exe) return `${bin} CLI not on PATH — skipped MCP registration`;
      const msgs = [];
      // Idempotent: clear previous entries first (errors just mean "not there").
      for (const name of Object.values(SERVER_NAMES)) if (!ctx.dryRun && isWired(name)) runCli(exe, removeArgs(name), ctx);
      for (const [name, s] of Object.entries(servers)) {
        const r = runCli(exe, addArgs(name, s), ctx);
        msgs.push(r.ok ? (ctx.dryRun ? r.out : `registered ${name}`) : `failed to register ${name}: ${r.out.split("\n").slice(-3).join(" ")}`);
      }
      return msgs.join("; ");
    },
    unwire(ctx) {
      const exe = which(bin);
      if (!exe) return `${bin} CLI not on PATH`;
      const msgs = [];
      for (const name of Object.values(SERVER_NAMES)) {
        if (!isWired(name)) continue;
        const r = runCli(exe, removeArgs(name), ctx);
        msgs.push(r.ok ? `${ctx.dryRun ? "would remove" : "removed"} ${name}` : `failed to remove ${name}: ${r.out}`);
      }
      return msgs.join("; ") || "nothing to do";
    },
  };
}

const AGENTS = [
  {
    ...cliAdapter({
      id: "claude", label: "Claude Code", bin: "claude", dirs: [path.join(HOME, ".claude")],
      removeArgs: (n) => ["mcp", "remove", "-s", "user", n],
      addArgs: (n, s) => ["mcp", "add", "-s", "user", n, "--", s.command, ...s.args],
      isWired: (n) => { try { return !!(readJson(path.join(HOME, ".claude.json")).mcpServers || {})[n]; } catch { return false; } },
    }),
    skillDirs: () => [path.join(HOME, ".claude", "skills")],
  },
  {
    ...jsonAdapter({
      id: "opencode", label: "OpenCode", bin: ["opencode"], dirs: [path.join(XDG, "opencode")],
      configFile: () => ["opencode.jsonc", "opencode.json"].map((f) => path.join(XDG, "opencode", f)).find(exists) || path.join(XDG, "opencode", "opencode.json"),
      key: ocBag,
      shape: jsonServer.opencode,
      pre: (c) => {
        if (c.$schema === undefined) c.$schema = "https://opencode.ai/config.json";
        // reach 0.1.x registered the desktop server as `cu`; it is now `reach-desktop`.
        for (const bag of [c.mcp, c.mcp && c.mcp.servers]) {
          const cu = bag && bag.cu;
          if (cu && Array.isArray(cu.command) && /computer-use-linux/.test(cu.command[0] || "")) delete bag.cu;
        }
        // Drop entries reach may have written in the other (1.x vs 2.x) location.
        const other = ocUsesServers(c) ? c.mcp : c.mcp && c.mcp.servers;
        if (other) for (const n of Object.values(SERVER_NAMES)) if (other[n] && other[n].type) delete other[n];
      },
    }),
    // OpenCode also reads ~/.claude/skills and ~/.agents/skills.
  },
  {
    ...cliAdapter({
      id: "codex", label: "Codex CLI", bin: "codex", dirs: [path.join(HOME, ".codex")],
      removeArgs: (n) => ["mcp", "remove", n],
      addArgs: (n, s) => ["mcp", "add", n, "--", s.command, ...s.args],
      isWired: (n) => {
        try {
          const t = fs.readFileSync(path.join(process.env.CODEX_HOME || path.join(HOME, ".codex"), "config.toml"), "utf8");
          return t.includes(`[mcp_servers.${n}]`) || t.includes(`[mcp_servers."${n}"]`);
        } catch { return false; }
      },
    }),
    skillDirs: () => (exists(path.join(HOME, ".codex", "skills")) ? [path.join(HOME, ".codex", "skills")] : []),
  },
  cliAdapter({
    id: "gemini", label: "Gemini CLI", bin: "gemini", dirs: [path.join(HOME, ".gemini")],
    removeArgs: (n) => ["mcp", "remove", "-s", "user", n],
    addArgs: (n, s) => ["mcp", "add", "-s", "user", n, s.command, ...s.args],
    isWired: (n) => { try { return !!(readJson(path.join(HOME, ".gemini", "settings.json")).mcpServers || {})[n]; } catch { return false; } },
  }),
  {
    ...jsonAdapter({
      id: "cursor", label: "Cursor Agent", bin: ["cursor-agent"], dirs: [path.join(HOME, ".cursor")],
      configFile: () => path.join(HOME, ".cursor", "mcp.json"),
      key: (c, create) => (create ? (c.mcpServers = c.mcpServers || {}) : c.mcpServers || {}),
      shape: jsonServer.cursor,
    }),
    skillDirs: () => [path.join(HOME, ".cursor", "skills")],
  },
  {
    ...jsonAdapter({
      id: "crush", label: "Crush", bin: ["crush"], dirs: [path.join(XDG, "crush")],
      configFile: () => path.join(XDG, "crush", "crush.json"),
      key: (c, create) => (create ? (c.mcp = c.mcp || {}) : c.mcp || {}),
      shape: jsonServer.crush,
      pre: (c) => { if (c.$schema === undefined) c.$schema = "https://charm.land/crush.json"; },
    }),
    skillDirs: () => [path.join(XDG, "crush", "skills")],
  },
];

/* Shared location read by OpenCode, Codex, Gemini CLI and others. */
const SHARED_SKILL_DIR = path.join(HOME, ".agents", "skills");

/* -------------------------------- skills -------------------------------- */

function copySkill(src, destRoot, name, ctx) {
  const dest = path.join(destRoot, name);
  if (exists(dest) && !exists(path.join(dest, MARKER))) {
    if (!ctx.force) return `kept your own ${dest} (use --force to replace)`;
  }
  if (ctx.dryRun) return `would install ${dest}`;
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(destRoot, { recursive: true });
  fs.cpSync(src, dest, { recursive: true });
  fs.writeFileSync(path.join(dest, MARKER), "This skill was copied here by `reach install`; `reach uninstall` removes it.\n");
  return `installed ${dest}`;
}

function removeSkill(destRoot, name, ctx) {
  const dest = path.join(destRoot, name);
  if (!exists(path.join(dest, MARKER))) return null;
  if (!ctx.dryRun) fs.rmSync(dest, { recursive: true, force: true });
  return `${ctx.dryRun ? "would remove" : "removed"} ${dest}`;
}

module.exports = { AGENTS, SERVER_NAMES, SHARED_SKILL_DIR, copySkill, removeSkill, readJson, writeJson, stripJsonc, which, exists, runCli };
