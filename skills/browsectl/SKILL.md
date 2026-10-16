---
name: browsectl
description: "Control a real Google Chrome from the shell with the `browsectl` command (or `reach browser`). Use whenever a task needs to open, read, search, click, type into, fill, or screenshot a web page — for example 'open X', 'search for Y', 'check site Z', 'find the price on this page', 'log into my account and look at W', 'screenshot that page', or testing a local dev server. Prefer browsectl over curl/fetch whenever a page needs JavaScript, a login, or real interaction. Triggers on: browser, browse, open a URL, website, webpage, navigate, click, fill a form, login, screenshot a page, scrape a page, look something up online."
---

# Browsing the web with `browsectl`

`browsectl` drives a real Chrome over the DevTools Protocol from the shell, so it
works in any agent harness — no MCP required. The browser runs in its own
persistent profile, so your normal browsing session is untouched.

## First, check it is running

```bash
browsectl status
```

If it says `down`, start it:

```bash
browsectl launch            # headful (watch it work)
browsectl launch --headless # no window
```

## Core loop

```bash
browsectl newtab https://example.com   # open in a NEW tab (do this by default)
browsectl snapshot                     # page title + text + interactive elements with [ref] numbers
browsectl click <ref>                  # click element <ref> from the latest snapshot
browsectl type <ref> "text" --enter    # type into a field (--enter submits)
browsectl snapshot                     # re-snapshot after the page changes
```

Other commands:

| Command | What it does |
| --- | --- |
| `goto <url> [--new]` | navigate the **current** tab (or open a new one with `--new`) |
| `newtab <url>` | open in a new tab (safe default) |
| `text` | visible text of the page |
| `html` | full page HTML |
| `eval <js>` | run JavaScript in the page |
| `screenshot [file]` | save a PNG of the page |
| `tabs` / `back` / `forward` / `reload` | tab and history control |
| `status` / `close` | connection state / quit Chrome |

## Rules

- **Prefer `newtab` over `goto`.** Tabs belong to the user; never navigate away
  from or close a tab they may be using (checkout, banking, email, tickets).
- Always `snapshot` before `click`/`type` — refs are numbered from the most
  recent snapshot and are invalidated by navigation.
- Re-snapshot after any click or submit before the next action.
- Prefer `snapshot` over `html`; it is smaller and shows only what is actionable.
- Do not click purchase/pay/send/delete/submit controls that change real-world
  state unless the user explicitly asks.

## Configuration

| Env var | Default | Purpose |
| --- | --- | --- |
| `BROWSER_CDP_PORT` | `9222` | DevTools port |
| `BROWSER_PROFILE_DIR` | `~/.local/share/reach/chrome-profile` | Chrome profile to use |
| `CHROME_BIN` | auto-detected | Chrome/Chromium executable |

Point `BROWSER_PROFILE_DIR` at your real profile (e.g.
`~/.config/google-chrome`) to share your logins — note that Chrome refuses
remote debugging on the *default* data directory, so use a copy, a bind mount, or
a symlinked path you control.
