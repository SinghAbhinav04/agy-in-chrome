<p align="center"><img src="assets/logo.svg" width="72" alt=""></p>

<h1 align="center">Agy in Chrome</h1>

<p align="center">
Let <a href="https://antigravity.google">Antigravity CLI</a> (<code>agy</code>) browse in <b>your own Chrome</b>, in its own tab group, while you keep working.
</p>

---

Agy in Chrome is an agy plugin: a Chrome extension plus a small MCP server. agy gets 25 browser tools: open and search, click, type, fill forms, drag, upload, read pages, debug, take screenshots and record video. All of it happens in a blue **Antigravity** tab group inside the Chrome you already use, with your logins.

Agent tabs stay **behind your tabs**. Clicks and keystrokes go into the agent's tab through the Chrome DevTools Protocol, never through your real mouse or keyboard. You can keep using Chrome, or another app, while agy works, and nothing pops to the front.

## Demo

<p align="center">
  <a href="assets/demo.mp4"><img src="assets/demo.webp" width="880" alt="Agy in Chrome demo: fills a real job application in stealth mode and stops before Submit, researches five pages and writes report.txt, then finds a Reddit post, zooms in and takes a region screenshot"></a>
</p>

<p align="center">
  <a href="assets/demo.mp4"><b>▶ Watch the full video</b></a> (1080p, 89 s, with music; the preview above plays at 2× speed)
</p>

What happens in the clip:

1. **Applies to a real job.** Opens a careers page on Lever, finds an engineering role and clicks Apply. Then it types the author's name, email, location and GitHub in **stealth mode** (`stealth: true`: human typing rhythm, curved mouse paths). It skips phone and address, and stops on **Submit application** without pressing it.
2. **Researches five pages and writes a report.** A web search, a news article, Wikipedia, the job description and recent news, read with `pilot_read`, then summarised into `report.txt` with sources.
3. **Zoom and screenshot.** Searches Reddit, opens a post, zooms in, takes a region screenshot (`pilot_screenshot` with `region`) and opens the saved file.

Each scene was recorded with `pilot_record_start` / `pilot_record_stop` from a **background tab** of a normal Chrome, while the user's own tab stayed in front. **The whole video was recorded by agy-in-chrome's own recording feature.** The steps are the plugin's MCP tool calls, the same ones agy makes. The cursor and "Filling field" labels are the extension's overlay. The captions, camera zooms and music were added afterwards.

## Contents

- [Demo](#demo)
- [Highlights](#highlights)
- [Setup guide](#setup-guide)
- [Using it](#using-it)
- [Tools](#tools)
- [Performance and token cost](#performance-and-token-cost)
- [How it works](#how-it-works)
- [Configuration](#configuration)
- [Troubleshooting](#troubleshooting)
- [Security and privacy](#security-and-privacy)
- [Development and tests](#development-and-tests)
- [Limits](#limits)

## Highlights

- **Your browser, not a second one.** No separate Chromium, no remote-debugging flags, no logging in again. agy only touches tabs in its own group; your other tabs are never read, navigated or closed.
- **Runs in the background.** Clicking, typing, scrolling, screenshots and recording all work while the agent tab is hidden behind yours.
- **Background screen recording.** `pilot_record_start` / `pilot_record_stop` record only the agent tab, from Chrome's own renderer, to mp4, webm, gif or avi. Switching tabs, covering the window or using another app doesn't affect the video.
- **Screenshots** of the viewport, the full page, one element or a zoomed region. They're saved to a file, so they cost no tokens unless the model asks to see one.
- **Lean on tokens.** Snapshots are one line per element, actions return only what changed, and lookups return a few lines. See [the numbers](#performance-and-token-cost).
- **Handles hard pages:**
  - closed shadow DOM, same-origin and cross-origin iframes (for example card fields)
  - rich editors and React-controlled inputs
  - inner scroll panels, hover menus and right-click menus
  - HTML5 drag and drop, drop zones, downloads
  - `alert` / `confirm` / "Leave site?" dialogs, which are accepted automatically and reported
- **Several agy windows, one Chrome.** Each agy session keeps its own tab and never closes another session's tabs. If the session that owns the connection exits, another one takes over.
- **Stealth mode (human-like interaction).** Interacts with pages like a real person: natural typing cadence with randomized key dwell and flight times, curved Bezier mouse paths with deceleration and micro-jitter, realistic click press-and-hold dwell times, smooth incremental scrolling, and `navigator.webdriver` masking.
- **Visible cursor.** An animated cursor, highlight and click ripple are drawn in the page, so recordings show what the agent did.

## Setup guide

Setup takes about five minutes and is done once. It works on Windows, macOS and Linux.

### 1. Check the requirements

| You need | Check with | Get it |
|---|---|---|
| Node.js 18 or newer | `node -v` | [nodejs.org](https://nodejs.org) (LTS) |
| Google Chrome (or another Chromium browser that loads unpacked extensions) | — | [google.com/chrome](https://www.google.com/chrome/) |
| Antigravity CLI (`agy`) | `agy` starts in a terminal | [antigravity.google](https://antigravity.google) |
| Git | `git --version` | [git-scm.com](https://git-scm.com) |
| *Optional:* ffmpeg, for mp4/webm/gif recordings | `ffmpeg -version` | Windows: `winget install Gyan.FFmpeg` · macOS: `brew install ffmpeg` · Linux: `sudo apt install ffmpeg` |

Without ffmpeg everything still works, but recordings are saved as `.avi`.

### 2. Get the code and run the installer

Clone it somewhere permanent. The plugin is linked to this folder, so don't delete or move it later.

```bash
git clone https://github.com/SinghAbhinav04/agy-in-chrome.git
cd agy-in-chrome
node scripts/install.mjs --allow-tools
```

You should see:

```text
> Installing server dependencies
> Installing plugin at ~/.gemini/config/plugins/agy-in-chrome
> Pre-approved 25 agy-in-chrome tool(s) in ~/.gemini/antigravity-cli/settings.json (backup: settings.json.bak)
ffmpeg: found (recordings saved as mp4)
```

What the installer does:

| Step | Details |
|---|---|
| Server dependencies | Runs `npm install` in `server/` |
| Plugin | Links this folder into `~/.gemini/config/plugins/agy-in-chrome`. Use `--copy` to copy it instead |
| `mcp_config.json` | Writes the absolute path to the server for your machine |
| `--allow-tools` | Pre-approves this plugin's 25 tools (and nothing else) in agy, so it doesn't ask before every browser step. Leave the flag out if you'd rather approve each step. `settings.json` is backed up first |
| `--disable-old` | Disables the older `agy-chrome-pilot` plugin, if you had it |

### 3. Load the extension in Chrome

1. Open **`chrome://extensions`** in the Chrome you use every day.
2. Turn on **Developer mode** (switch in the top-right corner).
3. Click **Load unpacked** and select the **`extension`** folder inside the cloned repo, for example `C:\Users\you\agy-in-chrome\extension`. The installer prints the exact path.
4. *Optional:* pin it via the puzzle-piece icon so you can see its badge.

> Remove the older *Agy Chrome Pilot* / *Antigravity Chrome Pilot* extension if it's still loaded. Two extensions on the same port cause connection errors.

### 4. Start agy and check the connection

1. Start (or restart) `agy`, so it loads the plugin.
2. Ask it something simple:

   ```text
   > open example.com in chrome and tell me the heading
   ```

3. Check the result:
   - A blue **Antigravity** tab group appears with example.com in it.
   - Your current tab stays in front.
   - The extension badge shows **ON**.
   - agy answers "Example Domain".

The badge shows **…** while agy isn't running; that's normal. Chrome also shows a bar saying *"Agy in Chrome" started debugging this browser* while agent tabs are open. It comes from Chrome itself and can't be hidden.

### Updating

```bash
cd agy-in-chrome
git pull
node scripts/install.mjs --allow-tools   # picks up new tools
```

Then click the **reload** icon on the Agy in Chrome card in `chrome://extensions` and restart agy.

### Uninstalling

```bash
node scripts/install.mjs --uninstall
```

This removes the plugin link and only this plugin's tool approvals (agy's `settings.json` is backed up first). Then remove the extension in `chrome://extensions` and delete the folder.

## Using it

Just ask agy. For example:

```text
> find the cheapest 1TB NVMe on amazon.in and add it to the cart
> open my GitHub notifications and summarise the unread ones
> fill this form with the details from notes.txt and stop before submitting
> record yourself signing up on localhost:3000 and give me the video
> why is the checkout page on staging throwing an error? check the console and network
```

agy starts with `pilot_start`, works in the Antigravity group, and tells you where it saved files:

| Output | Default folder |
|---|---|
| Screenshots | `~/Pictures/agy-in-chrome` |
| Recordings | `~/Videos/agy-in-chrome` |
| Downloads | Your normal Chrome download folder (`pilot_downloads` returns the path) |

To watch agy work in the foreground instead, ask it to start with `background: false`, or set `AGY_PILOT_BACKGROUND=0`.

## Tools

| Tool | What it does |
|---|---|
| **Session and tabs** | |
| `pilot_start` | Connect to Chrome and prepare the tab group (`background` defaults to true, `stealth` for human-like interaction) |
| `pilot_tabs` | List agent tabs (yours marked `*`, another agy session's tabs marked) and running recordings |
| `pilot_open` | Open a URL in the current agent tab, or `newTab: true`. Returns the page snapshot |
| `pilot_search` | Opens the DuckDuckGo, Google or Bing results page directly |
| `pilot_navigate` | A URL, or `back` / `forward` / `reload` |
| `pilot_select_tab` · `pilot_close_tab` · `pilot_close_group` | Tab control. Never closes another session's tabs |
| **Reading the page** | |
| `pilot_snapshot` | Interactive elements as `[uid]` lines with state (checked, expanded, selected…). `query="login button"` returns only the best matches. `frame=f7` lists a cross-origin iframe |
| `pilot_read` | Main article text first (`all` for the whole page), one element (`uid`), or only lines matching `find` |
| `pilot_logs` | Console messages (`onlyErrors`) or network requests (`kind: "network"`), filtered by `pattern` |
| `pilot_eval` | JavaScript with statements and top-level `await` |
| **Acting** | |
| `pilot_click` | By uid, text or selector, or `x,y` from a screenshot. `button` right/middle, `clicks` 2–3, `modifiers`, `hover`. Waits for the new page when the click navigates |
| `pilot_fill` | Text inputs, rich editors (Slack, Notion, Docs), selects by option text, checkboxes and radios. Falls back to real typing when a site rejects scripted values. With no target, types into the focused element |
| `pilot_press` | Keys, combos and sequences: `"ctrl+a Backspace"`, `"ArrowDown"`, `repeat` |
| `pilot_drag` | Sliders, sortable lists, HTML5 drag and drop, canvas |
| `pilot_scroll` | The page, or the panel under an element or point (Gmail, chat panes). `uid` alone scrolls that element into view |
| `pilot_upload` | Files into `<input type=file>`, or dropped onto a drop zone |
| `pilot_wait` | Until text or a selector appears or disappears, instead of fixed sleeps |
| `pilot_downloads` | Recent downloads with saved file paths. `wait: true` waits for the current one to finish |
| `pilot_batch` | Several actions (click, hover, fill, press, scroll, navigate, wait, drag) in one call, with one diff at the end |
| **Emulation and capture** | |
| `pilot_viewport` | Emulate a screen size or a mobile device in the agent tab only. Your window is never resized |
| `pilot_screenshot` | Viewport, `fullPage`, one element (`uid`) or a zoomed `region`. Options: `clean` (no cursor), `png`, `inline` (returns the image plus click coordinates) |
| `pilot_record_start` · `pilot_record_stop` | Background video recording of an agent tab: mp4, webm, gif or avi |

## Performance and token cost

Measured with `node tests/bench.mjs` on Hacker News (`/newest`), with the agent tab in the background and another tab in front. Times are medians of 3 runs. Tokens are the size of what the tool returns to the model: text/4, plus about w×h/750 for images.

| Step | Agy in Chrome | Claude in Chrome |
|---|---|---|
| Open a page | **0.35 s**, returns a 60-element snapshot (~890 tokens) | 1.3 s |
| Click a link that navigates | **0.47 s**, returns a diff (~25 tokens) | 1.5 s |
| Scroll | **0.08 s**, 7 tokens | 0.8 s, plus a screenshot (~1.5k tokens) |
| Screenshot | 0.15 s, saved to a file (**25 tokens**); inline ~860 tokens | 0.13 s, always inline (~1.5k tokens) |
| Full element list | ~3.2k tokens for 200 elements; ~890 for the default 60 | ~3.7k tokens (`read_page`) |
| Find an element | **~27 tokens** (`query=`) | ~250 tokens (`find`) |
| Page text | ~1k tokens, or **~170** with `find=` | ~850 tokens |
| Network log | Includes requests from the page load | Starts empty until the first call |
| Tool definitions | 25 tools, ~2.5k tokens | ~5k tokens (estimate) |
| Your own tab while it works | Stays in front | The agent's tab comes to the front |

The Claude in Chrome numbers came from running the same steps once by hand in the same browser, so treat them as indicative. Hovering on a background tab is the slowest action here, at about 0.7 s, because Chrome only delivers mouse moves with a rendered frame.

### Where the token savings come from

| Where tokens go | What Agy in Chrome does |
|---|---|
| Tool definitions (sent every turn) | Short descriptions, rarely used settings moved to env vars, and the SDK's per-tool `$schema` URL stripped |
| Page snapshots | One short line per element (`[e12] a "Pricing" ->/pricing`), same-site links as paths, labels capped at 60 chars, 60 elements by default. Cross-origin iframes are summarised in one line |
| After each action | **A diff, not a new snapshot.** uids stay stable on a page, so a click returns only changed and new elements, or `(no visible change)` |
| Missed targets | "Not found" errors list the 5 closest controls with uids, so the model can retry without a new snapshot |
| Round trips | `pilot_batch` runs a known sequence (fill → fill → click) in one call |
| Finding and reading | `query=` and `find=` return matching lines only |
| Waiting | `pilot_wait` returns as soon as something appears, so there are no screenshot-and-retry loops |
| Images | Screenshots go to disk; `inline` sends a ≤1024 px JPEG only when the model needs to look; `region` zooms into part of the page |
| Video | Recordings never pass through the model; you get a path and a one-line summary |

## How it works

```
agy ──stdio (MCP)──► server/index.mjs ──ws://127.0.0.1:38945──► extension/background.js (your Chrome)
                      │  recorder.mjs                              ├─ chrome.tabs / tabGroups → the "Antigravity" group
                      │  frames → ffmpeg / avi                     ├─ chrome.scripting        → dom.js, overlay.js (snapshots, cursor)
                      ▼                                            ├─ chrome.debugger (CDP)   → input, dialogs, screenshots, screencast
               ~/Videos, ~/Pictures                                └─ chrome.downloads        → saved file paths
```

- **Bridge.** The first agy session listens on `127.0.0.1:38945` and the extension connects to it. Other agy sessions send their calls to that one over HTTP. Each call carries a session id, so every session keeps its own current tab.
- **Background tabs.** Chrome normally stops rendering hidden tabs. The extension turns on CDP focus emulation for agent tabs, so they keep running as if focused. Mouse moves, captures and some layout updates still wait for a rendered frame on a hidden tab. For those steps the extension briefly runs a tiny 32 px screencast, which makes Chrome render the tab on demand.
- **Input.** Clicks and keys are trusted CDP input events (`Input.dispatchMouseEvent`, `insertText`, drag interception), so sites treat them like real user input. Your real cursor is never involved.
- **Finding elements.** `dom.js` walks open and closed shadow roots and same-origin iframes, and computes accessible names. Cross-origin iframes are scripted per frame, and their controls get uids like `f7:e3`.
- **Waiting.** After an action, the extension follows the main frame's navigation events (requested, committed, stopped). It waits for the new page only when one is actually loading.
- **Recording.** `Page.startScreencast` streams JPEG frames of the agent tab. The server writes them to disk and encodes them on stop: mp4/webm with ffmpeg, gif with a generated palette, or a built-in Motion-JPEG AVI writer without ffmpeg.

## Configuration

Set these in the `env` block of `mcp_config.json`:

| Variable | Default | |
|---|---|---|
| `AGY_PILOT_GROUP` / `AGY_PILOT_COLOR` | `Antigravity` / `blue` | Tab group name and colour |
| `AGY_PILOT_BACKGROUND` | `1` | `0` brings agent tabs to the front |
| `AGY_PILOT_STEALTH` | `0` | `1` enables stealth mode (human-like typing cadence, curved mouse movement, realistic click dwell times) |
| `AGY_PILOT_PORT` | `38945` | Also change `BRIDGE_PORT` in `extension/background.js` |
| `AGY_PILOT_OUTPUT_DIR` | unset | One folder for screenshots and recordings |
| `AGY_PILOT_REC_WIDTH` / `AGY_PILOT_REC_QUALITY` / `AGY_PILOT_REC_BADGE` | `1280` / `70` / `1` | Recording size, JPEG quality, REC badge |
| `AGY_PILOT_KEEP_FRAMES` | `0` | Keep raw frames after encoding |
| `AGY_FFMPEG` | `ffmpeg` on PATH | Path to ffmpeg |
| `AGY_CHROME_BROWSER_URL` | unset | Optional remote-debugging fallback |

## Troubleshooting

| Symptom | Fix |
|---|---|
| Badge shows **…** / "extension is not connected" | Start or restart agy. Click the extension icon to retry right away (it backs off up to 15 s while agy is closed) |
| Errors page lists `WebSocket ... ERR_CONNECTION_REFUSED` | These come from an older version or from the old *Agy Chrome Pilot* extension. Remove the old extension, reload this one and press **Clear all**. The current version checks `/health` first and logs nothing while agy is closed |
| A bar saying *"Agy in Chrome" started debugging this browser* | Chrome shows it whenever an extension uses `chrome.debugger`, and extensions can't hide it. It goes away when the agent tabs close |
| Clicks or typing fail on one tab | DevTools is open on that agent tab. Close DevTools; only one debugger can attach |
| agy asks permission for every browser step | Re-run `node scripts/install.mjs --allow-tools` |
| Recording saved as `.avi` | ffmpeg isn't on PATH. Install it or set `AGY_FFMPEG` |
| Port 38945 is taken by something else | Set `AGY_PILOT_PORT` and change `BRIDGE_PORT` in `extension/background.js` to match, then reload the extension |
| Nothing happens on `chrome://` pages or the Web Store | Chrome blocks extensions there |

## Security and privacy

- **Everything stays on your machine.** The server listens only on `127.0.0.1`. There is no telemetry and no cloud service.
- **Web pages can't use the bridge.** Only a `chrome-extension://` origin may open the WebSocket. HTTP calls that carry a web origin are rejected, and `/rpc` only accepts JSON, so a site can't drive your browser with a cross-site request. The test suite checks this from a real page.
- **Scope.** agy only acts on tabs in its own group. The extension needs `<all_urls>` and `debugger` to work on any site in those tabs, `tabs`/`tabGroups` to manage the group, and `downloads` to report saved paths.
- **Not changed for you:** camera, microphone, location and notification permissions. Granting them would apply to your whole browser, not just agent tabs.
- Anything agy reads goes to the model you run agy with, so the usual care applies with sensitive pages.

## Development and tests

```bash
cd server
npm test               # checks against local test pages (no internet needed)
npm run bench          # speed and token cost on news.ycombinator.com
REAL=1 npm test        # same suite in your own Chrome (quit agy first)
```

With `REAL=1` the tests use the extension already loaded in your Chrome. They open background tabs in the Antigravity group, close them again when done, and delete the one test file they download. PowerShell: `$env:REAL=1; npm test`.

The tests never touch your Chrome profile or a running agy. They start a throwaway Chrome profile in an off-screen window, load a copy of the extension pointed at test ports (38999/38998), and talk to the MCP server over stdio exactly as agy does. Set `CHROME_PATH` if Chrome isn't in a standard location.

The suite covers:

- shadow DOM and same-origin/cross-origin iframes
- selects, checkboxes, controlled inputs and editors
- key combos, hover, right-click and double click
- slider and HTML5 drag, drop-zone upload, downloads
- logs, `wait`, screenshots, viewport, inner scroll panels
- navigation after a click, `batch`
- two agy sessions sharing a browser, with takeover when one exits
- bridge security checks
- gif recording, and checking that your own tab stayed in front

```
extension/   manifest, background.js (bridge, tabs, CDP), dom.js (deep DOM helpers), overlay.js (cursor)
server/      index.mjs (MCP tools, bridge server), recorder.mjs (frames → video)
rules/       AGENTS.md – rules agy loads with the plugin
skills/      agy-in-chrome/SKILL.md – the browsing skill
scripts/     install.mjs
tests/       harness.mjs, suite.mjs, bench.mjs
```

## Limits

- Only frames directly inside the page are handled as cross-origin iframes; deeper nesting, and frames inside closed shadow roots, can still be clicked by `x,y` from a screenshot.
- Hover and drag on background tabs take 0.4–0.7 s, because Chrome ties mouse moves to rendered frames.
- One Chrome profile at a time: agy uses the profile the extension is loaded in.
- Console capture starts the first time `pilot_logs` reads the console on a tab (earlier messages are replayed). It isn't on from the start, because some bot checks detect it.
- Response bodies aren't captured in the network log; use `pilot_eval` with `fetch` when you need data.
- Native date and colour pickers aren't driven. Set the input with `pilot_fill` (for example `2026-12-01`) instead.

## License

[MIT](LICENSE)
