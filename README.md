# opencode-reach

**Give any coding agent eyes and hands.**

One install lets your agents drive a **real Chrome** and a **real Linux desktop**:
read pages and UI, click, type, scroll, and screenshot, using structure rather than
pixel-guessing. `reach install` finds the agents on your machine and wires all of them:

| Agent | Skills | MCP servers |
| --- | --- | --- |
| Claude Code | `~/.claude/skills` | `claude mcp add -s user` |
| OpenCode | `~/.claude/skills`, `~/.agents/skills` | `opencode.json` → `mcp.servers` (2.x) or `mcp` (1.x), Code Mode off, 120 s timeout |
| Codex CLI | `~/.agents/skills` (+ `~/.codex/skills`) | `codex mcp add` |
| Gemini CLI | `~/.agents/skills` | `gemini mcp add -s user` |
| Cursor Agent | `~/.cursor/skills` | `~/.cursor/mcp.json` |
| Crush | `~/.config/crush/skills` | `~/.config/crush/crush.json` |

Any other agent with a shell can use the `browsectl` command, and any MCP client can
launch `reach mcp browser` / `reach mcp desktop`.

```
┌─ any agent ───────────────────────────────────────────────────────────┐
│  browser_* tools / browsectl ──CDP──▶ Chrome (your browser / profile) │
│  desktop tools ──▶ computer-use-linux ──AT-SPI + portals──▶ desktop   │
└───────────────────────────────────────────────────────────────────────┘
```

| Half | Backed by | Interfaces | Needs |
| --- | --- | --- | --- |
| **Browser** | `browsectl` (this package, zero dependencies) | shell CLI **and** MCP server | Chrome / Chromium / Brave |
| **Desktop** | [`computer-use-linux`](https://github.com/agent-sh/computer-use-linux) (MIT) | MCP server + CLI | Linux: GNOME, KDE, Hyprland, niri, COSMIC, i3, X11 |

## Install

Requires **Node.js 22+**.

```bash
git clone https://github.com/iamhsouna/opencode-reach ~/.local/share/opencode-reach
cd ~/.local/share/opencode-reach
node bin/reach.js setup     # Linux desktop backend (optional)
node bin/reach.js install   # commands, skills, and MCP servers for every agent found
reach doctor                # check everything
```

or install globally from GitHub: `npm i -g github:iamhsouna/opencode-reach && reach setup && reach install`.

`install` is idempotent and safe to re-run. It:

- puts `reach` and `browsectl` launchers in `~/.local/bin`, so agent configs survive Node upgrades;
- copies skills, never overwriting a skill folder it did not create (`--force` to override);
- registers `reach-browser` and `reach-desktop` MCP servers, preserving the rest of each config
  and saving a timestamped `*.bak-reach-*` backup before editing a file.

Options: `--agents=claude,opencode`, `--no-desktop`, `--no-browser-mcp`, `--dry-run`.
`reach uninstall` reverts all of it.

Restart your agents afterwards, then ask:

> open news.ycombinator.com and summarise the top 5 stories
> fill in the signup form on localhost:3000 and tell me what errors show up
> take a screenshot and tell me what's on screen

## Browser: `browsectl`

### Use your own browser and logins

```bash
browsectl use user
```

1. In your everyday Chrome, Chromium, Brave or Edge (version 144 or newer), open
   `chrome://inspect/#remote-debugging` and turn on **Allow remote debugging for this browser instance**.
2. The first command asks you to **Allow** the connection, once per browser session.
   A small background broker keeps that approved connection open and shares it with
   every agent and command, so you are not asked on every click.

You don't need to copy your profile or restart the browser. Agents see your real sessions
(Gmail, GitHub, dashboards, and so on). Safety rules in this mode:

- Agents work only in tabs they open. Your tabs are untouched unless you hand one over
  with `browsectl tab <n>`.
- `closetab` refuses your tabs, and `browsectl close` only disconnects; it never quits your browser.
- Turning the toggle off, or closing the browser, revokes access immediately.

`browsectl use managed` switches back to the separate automation profile, which is the default
and runs on port 9333.

### Commands

Core loop: **open → snapshot → click/type → snapshot**. Chrome starts automatically.

```bash
browsectl open github.com/trending      # new tab; non-URLs are searched
browsectl snapshot                      # text + numbered elements
#   [4] textbox "Search" value=""
#   [7] select "Language" value="Any" options=[Any | Go | Rust]
#   [9] checkbox "Remember me" (checked)
browsectl type 4 "reach" --enter
browsectl select 7 Rust
browsectl click 12
browsectl wait "Results" ; browsectl screenshot --full
```

| Command | |
| --- | --- |
| `open <url\|search> [--here]`, `goto <url>` | new tab / current tab |
| `snapshot [--max N] [--no-text]` | page text + interactive elements (pierces shadow DOM, same-origin iframes) |
| `click <ref> [--double\|--right]` | real mouse events; detects overlays covering the target |
| `type <ref> <text> [--enter] [--append]` | React/Vue-safe input |
| `select <ref> <option…>` · `press <key>` · `hover <ref>` | `press Control+a`, `Shift+Tab`, `PageDown`, … |
| `scroll up\|down\|top\|bottom\|<ref>` | wheel events, so inner scroll panes work |
| `wait <text>` · `wait --selector css [--gone]` · `wait <ms>` | |
| `text` · `html [--selector]` · `eval <js\|->` · `screenshot [file] [--full] [--ref N]` | |
| `tabs` · `tab <n>` · `closetab [n] [--force]` · `back` · `forward` · `reload` | |
| `status` · `launch [--headless]` · `close` · `mcp` | |

MCP tools (same engine): `browser_open`, `browser_snapshot`, `browser_click`, `browser_type`,
`browser_select`, `browser_press`, `browser_scroll`, `browser_hover`, `browser_wait`,
`browser_text`, `browser_screenshot` (returns the image), `browser_eval`, `browser_tabs`.

| Env | Default | |
| --- | --- | --- |
| `BROWSER_MODE` | set by `browsectl use` | `user` (your browser) or `managed` |
| `BROWSER_USER_DATA_DIR` | auto-detect | which user browser to attach to |
| `BROWSER_CDP_PORT` | `9333` | managed browser's DevTools port |
| `BROWSER_PROFILE_DIR` | `~/.local/share/reach/chrome-profile` | Chrome profile |
| `CHROME_BIN` | auto-detect | browser executable |
| `BROWSER_HEADLESS` | off | `1` = auto-launch headless |
| `BROWSER_AUTOLAUNCH` | on | `0` = require `browsectl launch` |
| `BROWSER_DIALOG` | `auto` | JS dialogs: alerts accepted, confirm/prompt dismissed; or `accept` / `dismiss` |

Chrome refuses `--remote-debugging-port` on its default data directory, which is why
user mode goes through the `chrome://inspect` toggle instead.

## Desktop: `computer-use-linux`

`reach setup` installs it from npm (it downloads its prebuilt binary from the project's
GitHub releases), enables AT-SPI, and then:

- **GNOME:** installs the window-targeting Shell extension. Log out and back in afterwards.
- **Hyprland:** checks for `hyprctl`, `wtype` and `grim`.

```bash
reach desktop doctor
reach desktop windows           # open windows
reach desktop apps              # accessible applications
reach desktop state             # accessibility tree with element indices
reach desktop screenshot
```

Agents get the full tool set (`get_app_state`, `click`, `type_text`, `press_key`, `scroll`,
`list_windows`, …) through the `reach-desktop` MCP server.

The `reach-desktop` server sets `COMPUTER_USE_LINUX_PERSIST_REMOTE_DESKTOP=1`, so you
approve the input portal once. Apps that were already running before setup need a
restart to expose their accessibility tree.

## Security

These tools let an agent **act as you**.

- The desktop server can click and type anywhere you can, and screenshot everything on
  screen. Its `run_shell` tool stays disabled. Turn it off per agent when you do not
  need it (OpenCode: `"tools": { "reach-desktop_*": false }`), or skip it with
  `reach install --no-desktop`.
- In managed mode the browser uses its own profile and listens on `127.0.0.1` only.
  In user mode the broker's socket lives in your private `$XDG_RUNTIME_DIR` (mode 0600). It no longer passes
  `--remote-allow-origins=*`, so web pages cannot connect to the DevTools socket.
- `closetab` refuses to close tabs the agent did not open, and `confirm()` dialogs
  (such as "Delete?") are dismissed by default.
- Killing Chrome or the MCP server revokes access immediately.

## Development

```bash
npm test        # unit tests + end-to-end tests against headless Chrome and the MCP server
```

## Credits

- Desktop control is [`computer-use-linux`](https://github.com/agent-sh/computer-use-linux) by
  [agent-sh](https://github.com/agent-sh) (MIT). It is installed as a dependency, not vendored.
- `browsectl`, the MCP server, and the installer are original to this project.

## License

MIT © Hsouna Zinoubi
