---
name: browsectl
description: "Control a real Chrome browser: open pages, read them, click, type, fill forms, pick dropdowns, scroll, wait, and screenshot. Use whenever a task needs a web page that requires JavaScript, a login, or real interaction — 'open X', 'search for Y', 'check site Z', 'find the price on this page', 'log into my account and look at W', 'screenshot that page', or testing a local dev server. Prefer it over curl/fetch for anything interactive. Triggers on: browser, browse, open a URL, website, webpage, navigate, click, fill a form, login, screenshot a page, scrape a page, look something up online, test my web app."
---

# Browsing the web with reach

Two equivalent interfaces drive the same browser:

- **MCP tools** `browser_open`, `browser_snapshot`, `browser_click`, `browser_type`, … —
  use these when they are in your tool list.
- **Shell**: the `browsectl` command — works in any harness.

It runs in one of two modes (`browsectl status` shows which):

- **user**: the user's own running browser, with their logins. Act like a guest in
  someone else's browser: work only in tabs you open, and do not read or change
  unrelated accounts, settings or data.
- **managed**: a separate automation Chrome with its own profile, started automatically.

## Core loop

```bash
browsectl open https://example.com     # opens a NEW tab and waits for load
browsectl snapshot                     # title, text, and interactive elements with [ref]s
browsectl click 12                     # click element [12]
browsectl type 4 "hello" --enter       # replace the field's text, then press Enter
browsectl snapshot                     # ALWAYS re-snapshot after the page changes
```

A snapshot lists elements like:

```
[4] textbox "Search" value="old text"
[7] select "Country" value="France" options=[France | Germany | Spain]
[9] checkbox "Remember me" (checked)
[12] link "Pricing" -> /pricing (offscreen)
```

## Commands

| Command | What it does |
| --- | --- |
| `open <url or search terms>` | new tab (`--here` = current tab). Non-URLs are searched. |
| `snapshot [--max N] [--no-text]` | page text + numbered elements |
| `click <ref> [--double\|--right]` | real mouse click; reports navigation |
| `type <ref> <text> [--enter] [--append]` | fill a field (replaces by default) |
| `select <ref> <option…>` | choose in a `<select>` by text or value |
| `press <key>` | `Enter`, `Escape`, `Tab`, `ArrowDown`, `PageDown`, `Control+a`, … |
| `scroll down\|up\|top\|bottom\|<ref>` | scroll the page or bring an element into view |
| `hover <ref>` | open hover menus |
| `wait "text"` / `wait --selector css` / `--gone` / `wait 2000` | wait for content |
| `text` / `html [--selector css]` | full text / HTML |
| `eval "<js>"` | run JavaScript, print the result (good for extracting data) |
| `screenshot [file] [--full] [--ref N]` | save a PNG and print its path |
| `tabs` / `tab <n>` / `closetab [n]` | list / switch / close tabs you opened |
| `back` / `forward` / `reload` | history |
| `status` / `launch [--headless]` / `close` | browser lifecycle (`close` only disconnects in user mode) |
| `use user\|managed` | switch modes (only when the user asks) |

Text starting with `--`? Put `--` first: `browsectl type 3 -- --not-a-flag`.

## Rules

- **Open new tabs** (`open`) rather than navigating tabs the user may be using.
  In user mode the user's existing tabs are off-limits unless they ask you to use
  one (`tabs`, then `tab <n>`). `closetab` refuses tabs you did not open.
- If it says the browser does not allow remote debugging, ask the user to enable
  `chrome://inspect/#remote-debugging` (or to run `browsectl use managed`).
- Refs come from the **latest** snapshot and go stale after navigation or big
  DOM changes; on "no element with ref" just snapshot again.
- If a click says it was **covered** by something, a cookie banner or modal is
  in the way — close it first.
- JavaScript `confirm()`/`prompt()` dialogs are dismissed automatically (alerts
  accepted); the output says so.
- Do not click purchase/pay/send/delete/submit controls that change real-world
  state unless the user explicitly asked for that action.
- Do not type secrets the user did not give you for this purpose.

## Configuration

| Env var | Default | Purpose |
| --- | --- | --- |
| `BROWSER_MODE` | from `browsectl use` | `user` or `managed` |
| `BROWSER_CDP_PORT` | `9333` | managed browser's DevTools port |
| `BROWSER_PROFILE_DIR` | `~/.local/share/reach/chrome-profile` | Chrome profile |
| `CHROME_BIN` | auto-detected | Chrome/Chromium/Brave executable |
| `BROWSER_HEADLESS` | off | `1` = auto-launch without a window |
| `BROWSER_AUTOLAUNCH` | on | `0` = never start Chrome implicitly |
| `BROWSER_DIALOG` | `auto` | `accept` or `dismiss` all JS dialogs |
