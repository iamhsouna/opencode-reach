"use strict";
/* MCP tool definitions for the browser. Kept compact so small local models cope. */

const { Browser } = require("./browser");

const ref = { type: "integer", description: "Element ref number from the latest browser_snapshot" };
const obj = (properties = {}, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const RO = { readOnlyHint: true, destructiveHint: false };
const ACT = { readOnlyHint: false, destructiveHint: false };

function browserTools(b = new Browser()) {
  return [
    {
      name: "browser_open",
      description: "Open a URL (or search terms) in a NEW browser tab and wait for it to load. Starts Chrome if needed. Set new_tab=false to navigate the current tab instead.",
      inputSchema: obj({ url: { type: "string" }, new_tab: { type: "boolean", default: true } }, ["url"]),
      annotations: ACT,
      handler: (a) => b.open(a.url, { newTab: a.new_tab !== false }),
    },
    {
      name: "browser_snapshot",
      description: "Read the current page: title, URL, visible text, and numbered interactive elements [ref]. Call this before clicking/typing and again after the page changes.",
      inputSchema: obj({
        max_elements: { type: "integer", default: 250, description: "0 = no limit" },
        max_text: { type: "integer", default: 4000, description: "characters of page text; 0 = elements only" },
      }),
      annotations: RO,
      handler: (a) => b.snapshot({ maxElements: a.max_elements ?? 250, maxText: a.max_text ?? 4000 }),
    },
    {
      name: "browser_click",
      description: "Click an element by ref (real mouse events). Reports navigation if the click changed the page.",
      inputSchema: obj({ ref, double: { type: "boolean" }, right: { type: "boolean" } }, ["ref"]),
      annotations: ACT,
      handler: (a) => b.click(a.ref, { double: a.double, right: a.right }),
    },
    {
      name: "browser_type",
      description: "Type text into an input/textarea/rich editor by ref. Replaces existing text unless append=true. submit=true presses Enter afterwards.",
      inputSchema: obj({ ref, text: { type: "string" }, submit: { type: "boolean" }, append: { type: "boolean" } }, ["ref", "text"]),
      annotations: ACT,
      handler: (a) => b.type(a.ref, a.text, { submit: a.submit, append: a.append }),
    },
    {
      name: "browser_select",
      description: "Choose option(s) in a <select> dropdown by visible text or value.",
      inputSchema: obj({ ref, options: { type: "array", items: { type: "string" }, minItems: 1 } }, ["ref", "options"]),
      annotations: ACT,
      handler: (a) => b.select(a.ref, a.options),
    },
    {
      name: "browser_press",
      description: "Press a key or combo in the page, e.g. Enter, Escape, Tab, ArrowDown, PageDown, Control+a, Shift+Tab.",
      inputSchema: obj({ key: { type: "string" } }, ["key"]),
      annotations: ACT,
      handler: (a) => b.press(a.key),
    },
    {
      name: "browser_scroll",
      description: "Scroll the page: direction up|down|left|right|top|bottom, or pass ref to scroll an element into view.",
      inputSchema: obj({ direction: { type: "string", enum: ["up", "down", "left", "right", "top", "bottom"] }, ref, pixels: { type: "integer" } }),
      annotations: RO,
      handler: (a) => b.scroll(a.ref ?? a.direction ?? "down", a.pixels),
    },
    {
      name: "browser_hover",
      description: "Move the mouse over an element by ref (opens hover menus/tooltips).",
      inputSchema: obj({ ref }, ["ref"]),
      annotations: RO,
      handler: (a) => b.hover(a.ref),
    },
    {
      name: "browser_wait",
      description: "Wait until text (or a CSS selector) appears — or disappears with gone=true. Or just wait ms milliseconds.",
      inputSchema: obj({ text: { type: "string" }, selector: { type: "string" }, gone: { type: "boolean" }, ms: { type: "integer" }, timeout_ms: { type: "integer", default: 10000 } }),
      annotations: RO,
      handler: (a) => b.wait({ text: a.text, selector: a.selector, gone: a.gone, ms: a.ms, timeout: a.timeout_ms ?? 10000 }),
    },
    {
      name: "browser_text",
      description: "Get the full visible text of the current page (no elements).",
      inputSchema: obj({ max_chars: { type: "integer", default: 30000 } }),
      annotations: RO,
      handler: (a) => b.text({ max: a.max_chars ?? 30000 }),
    },
    {
      name: "browser_screenshot",
      description: "Screenshot the current tab (viewport by default, full_page for everything, or one element by ref). Returns the image.",
      inputSchema: obj({ full_page: { type: "boolean" }, ref }),
      annotations: RO,
      handler: (a) => b.screenshot({ full: a.full_page, ref: a.ref, format: "jpeg", quality: 75 }),
    },
    {
      name: "browser_eval",
      description: "Run a JavaScript expression in the page and return its JSON value. Use for data extraction when the snapshot is not enough.",
      inputSchema: obj({ expression: { type: "string" } }, ["expression"]),
      annotations: { readOnlyHint: false, destructiveHint: true },
      handler: (a) => b.eval(a.expression),
    },
    {
      name: "browser_tabs",
      description: "List tabs, or act on one: action=switch|close with tab (index or id), or back|forward|reload the current tab.",
      inputSchema: obj({ action: { type: "string", enum: ["list", "switch", "close", "back", "forward", "reload"], default: "list" }, tab: { type: "string" } }),
      annotations: ACT,
      handler: (a) => {
        const act = a.action || "list";
        if (act === "switch") return b.switchTab(a.tab);
        if (act === "close") return b.closeTab(a.tab);
        if (act === "back" || act === "forward" || act === "reload") return b.history(act);
        return b.tabs();
      },
    },
  ];
}

const BROWSER_INSTRUCTIONS =
  "Controls a real Chrome in its own profile. Loop: browser_open → browser_snapshot → browser_click/browser_type → browser_snapshot. " +
  "Refs come from the latest snapshot and go stale after the page changes. Open new tabs rather than navigating tabs the user is using. " +
  "Never submit purchases, payments, messages or deletions unless the user explicitly asked.";

module.exports = { browserTools, BROWSER_INSTRUCTIONS };
