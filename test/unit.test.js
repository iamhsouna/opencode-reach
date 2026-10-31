"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Sandbox HOME/XDG before loading modules that resolve config paths.
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "reach-test-"));
process.env.HOME = SANDBOX;
process.env.XDG_CONFIG_HOME = path.join(SANDBOX, ".config");

const { parseKey, parseRef, Browser } = require("../lib/browser");
const A = require("../lib/agents");
const { parseArgs } = require("../bin/browsectl");

test("parseKey: named keys, chars, combos, edit commands", () => {
  assert.deepEqual(parseKey("Enter"), { key: "Enter", code: "Enter", vk: 13, text: "\r", modifiers: 0, commands: undefined });
  const ctrlA = parseKey("Control+a");
  assert.equal(ctrlA.modifiers, 2);
  assert.equal(ctrlA.text, undefined);
  assert.deepEqual(ctrlA.commands, ["selectAll"]);
  assert.equal(parseKey("Shift+Tab").modifiers, 8);
  assert.equal(parseKey("x").code, "KeyX");
  assert.equal(parseKey("F5").vk, 116);
  assert.throws(() => parseKey("Hyper+a"), /unknown modifier/);
  assert.throws(() => parseKey("NotAKey"), /unknown key/);
});

test("parseRef accepts numbers and [n]", () => {
  assert.equal(parseRef("7"), 7);
  assert.equal(parseRef("[12]"), 12);
  assert.equal(parseRef(3), 3);
  assert.throws(() => parseRef("abc"), /expected an element ref/);
});

test("normalizeUrl", () => {
  const b = new Browser();
  assert.equal(b.normalizeUrl("example.com"), "https://example.com");
  assert.equal(b.normalizeUrl("localhost:3000/x"), "http://localhost:3000/x");
  assert.equal(b.normalizeUrl("http://a.b/c?d=1&e=2#f"), "http://a.b/c?d=1&e=2#f");
  assert.equal(b.normalizeUrl("about:blank"), "about:blank");
  assert.match(b.normalizeUrl("best pizza in tunis"), /^https:\/\/duckduckgo\.com\/\?q=best%20pizza/);
});

test("browsectl arg parsing keeps text after --", () => {
  assert.deepEqual(parseArgs(["3", "hi", "--enter"]), { pos: ["3", "hi"], flags: { enter: true } });
  assert.deepEqual(parseArgs(["--timeout", "500", "x"]), { pos: ["x"], flags: { timeout: "500" } });
  assert.deepEqual(parseArgs(["3", "--", "--literal"]), { pos: ["3", "--literal"], flags: {} });
});

test("stripJsonc handles comments, trailing commas, and URLs in strings", () => {
  const src = `{
    // comment
    "url": "https://x.y/z", /* block */
    "a": [1, 2,],
    "s": "a,}",
  }`;
  assert.deepEqual(JSON.parse(A.stripJsonc(src)), { url: "https://x.y/z", a: [1, 2], s: "a,}" });
});

test("opencode 2.x wiring: mcp.servers schema, timeout, codemode, preserves config, migrates `cu`, idempotent", () => {
  const dir = path.join(process.env.XDG_CONFIG_HOME, "opencode");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "opencode.json");
  fs.writeFileSync(file, JSON.stringify({
    theme: "system",
    mcp: { servers: { cu: { type: "local", command: ["/old/computer-use-linux", "mcp"] }, other: { type: "remote", url: "u" } } },
  }));
  const oc = A.AGENTS.find((a) => a.id === "opencode");
  const ctx = { dryRun: false, force: false, warn: () => {} };
  const servers = { "reach-browser": { command: "/x/reach", args: ["mcp", "browser"] } };
  oc.wire(servers, ctx);
  const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(cfg.theme, "system");
  assert.deepEqual(cfg.mcp.servers.other, { type: "remote", url: "u" });
  assert.equal(cfg.mcp.servers.cu, undefined, "old reach `cu` entry migrated");
  assert.deepEqual(cfg.mcp.servers["reach-browser"], { type: "local", command: ["/x/reach", "mcp", "browser"], codemode: false, timeout: 120000 });
  assert.equal(oc.wire(servers, ctx), "unchanged");
  assert.ok(oc.isWired("reach-browser"));
  oc.unwire(ctx);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).mcp.servers["reach-browser"], undefined);
});

test("skills: installs with marker, never clobbers user skills, uninstall removes only ours", () => {
  const src = path.join(__dirname, "..", "skills", "browsectl");
  const root = path.join(SANDBOX, "skills");
  const ctx = { dryRun: false, force: false };
  A.copySkill(src, root, "browsectl", ctx);
  assert.ok(fs.existsSync(path.join(root, "browsectl", "SKILL.md")));
  fs.mkdirSync(path.join(root, "mine"), { recursive: true });
  assert.match(A.copySkill(src, root, "mine", ctx), /kept your own/);
  assert.equal(A.removeSkill(root, "mine", ctx), null);
  assert.match(A.removeSkill(root, "browsectl", ctx), /removed/);
});

test.after(() => fs.rmSync(SANDBOX, { recursive: true, force: true }));
