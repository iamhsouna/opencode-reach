# opencode-reach

**Give your OpenCode agent eyes and hands.**

One install that adds two capabilities to an agent: it can drive a **real browser** and a **real Linux desktop** — reading pages and UI, clicking, typing, scrolling, and screenshotting — without pixel-guessing and without depending on MCP tool types your model or harness may not support.

```
┌─ your OpenCode agent ────────────────────────────────────────────┐
│                                                                  │
│   browser  ───▶  browsectl  ──CDP──▶  Chrome/Chromium            │
│                                                                  │
│   desktop  ───▶  computer-use-linux ──AT-SPI + portals──▶  GNOME │
│                                                                  │
└──────────────────────────────────────────────────────────────────┘
```

| Half | Backed by | Transport | Needs |
| --- | --- | --- | --- |
| **Browser** | `browsectl` (this package) | Chrome DevTools Protocol over the shell | Chrome/Chromium |
| **Desktop** | [`computer-use-linux`](https://github.com/agent-sh/computer-use-linux) (MIT) | MCP (stdio) | Linux, Node 22+ |

`browsectl` is dependency-free (Node built-ins only). The desktop half reuses the excellent `computer-use-linux` MCP server rather than reimplementing it.

## Why

- **Works everywhere.** `browsectl` is an ordinary shell command, so it works in any harness — including ones that restrict MCP tool types or run local models. The desktop half is an MCP server, which OpenCode consumes natively.
- **Structure over pixels.** The desktop server reads the AT-SPI accessibility tree, so the agent clicks *elements by role/name/index* instead of guessing coordinates. Faster, cheaper on tokens, and far less brittle.
- **Nothing of yours gets hijacked.** The browser runs in its own profile, and the agent is told to open new tabs rather than navigate your existing ones.

## Requirements

- **Node.js 22+** (uses the built-in `fetch` and `WebSocket`).
- **Google Chrome or Chromium** for the browser half.
- **Linux** for the desktop half (Wayland or X11). Everything else still gets the browser.

## Install

```bash
npm i -g opencode-reach
reach setup     # Linux desktop prerequisites (AT-SPI, GNOME extension, input)
reach install   # drop skills + wire the OpenCode MCP server
```

Or without installing:

```bash
npx opencode-reach help
```

`reach install` writes the skills to `~/.claude/skills` and `~/.agents/skills` and adds an `mcp.servers.cu` entry to your OpenCode config, preserving everything already there. Preview with `reach install --dry-run`.

## Quick start

```bash
reach doctor                     # what is ready?

# browser
browsectl launch
browsectl newtab https://news.ycombinator.com
browsectl snapshot

# desktop
reach desktop list_windows
reach desktop screenshot
```

Then just ask in OpenCode:

> open example.com and summarise the page
> take a screenshot and tell me what's on screen
> open the Files app and create a folder called demo

## Browser: `browsectl`

A tiny CDP client. Core loop: **open → snapshot → click/type → snapshot**.

```bash
browsectl status                       # is Chrome + CDP up?
browsectl launch [--headless]
browsectl newtab https://example.com   # open in a new tab (safe default)
browsectl snapshot                     # title, page text, interactive elements with [ref] numbers
browsectl click <ref>
browsectl type <ref> "text" --enter
browsectl text | html | eval "<js>" | screenshot [file]
browsectl tabs | back | forward | reload | close
```

| Env | Default | Purpose |
| --- | --- | --- |
| `BROWSER_CDP_PORT` | `9222` | DevTools port |
| `BROWSER_PROFILE_DIR` | `~/.local/share/reach/chrome-profile` | Chrome profile |
| `CHROME_BIN` | auto-detect | Chrome/Chromium binary |

Point `BROWSER_PROFILE_DIR` at your own profile to share logins. Note: Chrome
**refuses remote debugging on its default data directory**, so use a copy, a bind
mount, or another path you own (see the security note below).

## Desktop: `computer-use-linux`

`reach desktop …` forwards to the MCP server's own CLI, which doubles as a
scriptable client:

```bash
reach desktop doctor
reach desktop list_windows
reach desktop screenshot
reach desktop get_app_state      # screenshot + accessibility tree with element indices
reach desktop click <index>
reach desktop type_text "hello"
```

Once `reach install` has run, OpenCode exposes the same capabilities as tools
(`cu_screenshot`, `cu_click`, `cu_type_text`, …). The `cu` server is configured
with `codemode: false` so even small local models get direct tools, and with
`COMPUTER_USE_LINUX_PERSIST_REMOTE_DESKTOP=1` so the input portal grant is
remembered across sessions (you approve it once).

### Linux session notes

| | GNOME Wayland | X11 |
| --- | --- | --- |
| Screenshots | GNOME Shell / xdg-desktop-portal | `scrot`/`import` |
| Input | RemoteDesktop portal (consent once) or `ydotool` | `xdotool` |
| Window targeting | GNOME Shell extension (needs one relogin) | `wmctrl` + `xprop` |

`reach setup` runs `computer-use-linux setup` (enables AT-SPI) and
`computer-use-linux setup-window-targeting` (installs the GNOME Shell
extension). **Log out and back in** so GNOME loads the extension, then
`reach doctor`.

If portal input ever feels slow, install a native fallback:

```bash
sudo apt install ydotool && systemctl --user enable --now ydotoold
```

## Security

These tools let an agent **act as you**. Treat them accordingly.

- **The desktop half is destructive by design** — it can click and type anywhere
  the user can. Its optional `run_shell` tool is deliberately left disabled.
  Gate tools you do not want with OpenCode `permissions`:
  ```jsonc
  { "permissions": [ { "action": "cu_type_text", "resource": "*", "effect": "deny" } ] }
  ```
- **It can screenshot everything on screen.** Do not run it when sensitive data
  from other people is visible.
- **Sharing your real Chrome profile** means the agent inherits your logins. That
  is often the point, but it is your call — the default is a dedicated profile.
- Killing the browser/desktop server immediately revokes the agent's access.

## Credits

- Desktop control is [`computer-use-linux`](https://github.com/agent-sh/computer-use-linux)
  by [agent-sh](https://github.com/agent-sh) — MIT. `opencode-reach` depends on it
  and does not vendor or relicense it.
- `browsectl` and the installer are original to this project.

## License

MIT © Hsouna Zinoubi
