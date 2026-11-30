# Agy in Chrome

Lets [Antigravity CLI](https://antigravity.google) (`agy`) use **your own Chrome**: it works in its own blue `Antigravity` tab group next to your tabs, with your logins, and never opens a second browser.

It works on its own: agent tabs stay behind yours, its clicks and keys go into its tab through the Chrome DevTools Protocol (not your real mouse or keyboard), and you can keep working while it browses, records and takes screenshots.

## Features

- **Same browser, own tab group.** Only tabs in the `Antigravity` group can be touched; your other tabs are never navigated or closed.
- **Standalone by default.** Agent tabs never take focus. Pass `background: false` to `pilot_start` if you want to watch it in the foreground.
- **Visible cursor.** An animated cursor, element highlight and click ripple are drawn inside the page, so recordings show what the agent did.
- **Background tab recording.** `pilot_record_start` / `pilot_record_stop` record just the agent tab to an `.mp4` (or `.avi` without ffmpeg). It records Chrome's own render of that tab, not your screen, so switching tabs, covering the window or working elsewhere doesn't affect the video.
- **Screenshots.** Viewport, full page or a single element. Works while the tab is in the background, saves a file and returns the path. `clean` hides the agent cursor.
- **No popups.** `alert` / `confirm` / `prompt` / `beforeunload` dialogs in agent tabs are accepted automatically and reported back. The extension has access to all sites, so there's no per-site approval, and the installer can pre-approve the tools in agy.
- **Fast.** Searches open the results page directly, scrolling is instant, and actions continue as soon as the page is interactive instead of waiting for every image and ad to load.
- **Lean on tokens.** See [Token usage](#token-usage).
- **Everything Claude in Chrome does.** See [Compared with Claude in Chrome](#compared-with-claude-in-chrome).

## How it works

```
agy ──stdio MCP──► server/index.mjs ──ws://127.0.0.1:38945──► extension/background.js (your Chrome)
                     │  recorder.mjs                              ├─ chrome.tabs / tabGroups   → the "Antigravity" group
                     │  (frames → mp4/avi)                        ├─ chrome.scripting          → overlay.js cursor + snapshots
                     ▼                                            └─ chrome.debugger (CDP)     → input, dialogs, screenshots,
              ~/Videos/agy-in-chrome                                                              screencast frames, focus emulation
              ~/Pictures/agy-in-chrome
```

- The first agy session owns the port; other agy sessions forward their calls to it over `POST /rpc`, so several terminals can share one Chrome.
- **Background rendering:** Chrome normally stops painting hidden tabs. The extension enables CDP `Emulation.setFocusEmulationEnabled` on agent tabs, which keeps them rendering and "focused" while they're behind your tabs. That's what lets clicks, screenshots and recordings run in the background.
- **Recording:** `Page.startScreencast` streams JPEG frames of the agent tab. The extension caps them at about 2× the output fps (always keeping the newest frame) and sends them over the socket. The server writes them to disk and encodes them with ffmpeg on stop, or with a built-in Motion-JPEG AVI writer if ffmpeg isn't installed.

## Install

Requirements: Node 18+, Google Chrome, `agy`. Optional: `ffmpeg` on PATH for `.mp4` recordings.

```bash
git clone https://github.com/SinghAbhinav04/agy-in-chrome.git
cd agy-in-chrome
node scripts/install.mjs --allow-tools
```

The installer:
- installs the server dependencies;
- links the plugin into `~/.gemini/config/plugins/agy-in-chrome` (use `--copy` to copy instead);
- writes `mcp_config.json`;
- with `--allow-tools`, adds this plugin's tools (and only these) to agy's `permissions.allow`, after backing up `settings.json`;
- with `--disable-old`, disables the older `agy-chrome-pilot` plugin.

Then, once:
1. In Chrome open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and pick the `extension` folder.
2. Restart `agy`. The extension icon shows a blue **ON** badge when connected.

While an agent tab is controlled, Chrome shows a "started debugging this browser" bar. That bar comes from Chrome's `chrome.debugger` API and the extension can't hide it.

## Tools

| Tool | What it does |
|---|---|
| `pilot_start` | Connect to your Chrome and prepare the tab group (`background` defaults to true) |
| `pilot_tabs` | List agent tabs and running recordings |
| `pilot_open` | Open a URL in the current agent tab (`newTab` for another) |
| `pilot_search` | DuckDuckGo / Google / Bing results page directly |
| `pilot_navigate` | URL, or `back` / `forward` / `reload` |
| `pilot_select_tab` / `pilot_close_tab` / `pilot_close_group` | Tab control |
| `pilot_snapshot` | Interactive elements as `[uid]` lines with state (checked, expanded...). `query="login button"` returns only the best matches. Sees shadow DOM (open and closed) and same-origin iframes |
| `pilot_click` | uid / text / selector, or `x,y` from a screenshot. `button` right/middle, `clicks` 2-3, `modifiers`, `hover` |
| `pilot_fill` | Text inputs, rich editors (Slack, Notion, Docs), selects by option text, checkboxes/radios. Falls back to real typing when a site rejects scripted values. No target = type into the focused element |
| `pilot_press` | Keys, combos and sequences: `"ctrl+a Backspace"`, `"ArrowDown"`, `repeat` |
| `pilot_drag` | Sliders, sortable lists, HTML5 drag and drop, canvas |
| `pilot_scroll` | Page, or the panel under an element / point (Gmail, chat panes); `uid` alone scrolls it into view |
| `pilot_upload` | Files into `<input type=file>`, or dropped onto a drop zone |
| `pilot_wait` | Until text/selector appears or disappears, instead of fixed sleeps |
| `pilot_read` | Main article text first (`all` for the whole page), one element (`uid`), or only lines matching `find` |
| `pilot_eval` | JavaScript with statements and top-level `await` |
| `pilot_logs` | Console messages (`onlyErrors`) or network requests (`kind: "network"`), filtered by `pattern` |
| `pilot_viewport` | Emulate a screen size / mobile in the agent tab only; your window is never resized |
| `pilot_screenshot` | Viewport, `fullPage`, one element (`uid`) or a zoomed `region`; `clean`, `png`, `inline` (with click coordinates) |
| `pilot_record_start` / `pilot_record_stop` | Background video recording of an agent tab: mp4, webm, gif or avi |
| `pilot_batch` | Several actions (click, hover, fill, press, scroll, navigate, wait, drag) in one call, one diff at the end |

## Compared with Claude in Chrome

Everything Claude in Chrome's tools do is covered (coordinate clicks, hover, drag, key combos, `find`, form input, page text, console, network, resize, zoom, file upload, JavaScript, batching, GIF). On top of that:

- **Works in the background.** Clicks, typing, screenshots and recording all go to the agent tab while you use other tabs. Nothing comes to the front.
- **Real video,** not only GIFs: mp4/webm with the agent's cursor, recorded from Chrome's own renderer of the tab.
- **Diff results.** Actions return only what changed on the page, not a new screenshot or tree.
- **Closed shadow DOM, iframes, inner scroll panels and drop zones** are handled.
- **No per-site approval.** Dialogs (`alert`, `confirm`, "Leave site?") are accepted automatically and reported.
- **Viewport emulation is per tab,** so it never resizes your window.

Not covered: driving several Chrome profiles or browsers at once (agy uses the Chrome the extension is loaded in), and cross-origin iframes. Chrome only lets an extension see into those through separate frame scripts, so they show up as one `iframe` element; click them by `x,y`.

## Token usage

Most of the cost of browser agents is page state sent back to the model. This module keeps it small:

| Where tokens go | What Agy in Chrome does |
|---|---|
| Tool schemas (sent every turn) | Short descriptions; rarely changed settings moved to env vars; the SDK's per-tool `$schema` URL is stripped. 24 tools in ~9.7k chars. |
| Page snapshots | One short line per element (`[e12] a "Pricing" ->/pricing`), same-origin links shortened to paths, labels capped at 60 chars, default 60 elements, `viewportOnly` option. |
| After every action | **Diff instead of full snapshot.** uids stay stable on a page, so a click returns only changed and new elements, or `(no visible change)`. `fill` returns nothing by default. |
| Round trips | `pilot_batch` runs a known sequence (fill → fill → click) in one call with one diff at the end. |
| Finding things | `pilot_snapshot query="checkout button"` returns ~3 lines instead of a 60-line snapshot. |
| Reading pages | Main article first; `pilot_read find="price,plan"` returns matching lines instead of 8k chars of page text. |
| Waiting | `pilot_wait text=...` returns as soon as it appears, so there are no screenshot-and-retry loops. |
| Images | Screenshots are saved to disk and only the path is returned. `inline: true` sends a ≤1024px JPEG only when the model needs to look; `region` zooms into a small area instead of sending the whole screen. |
| Video | Recording never goes through the model; you get a file path and a one-line summary. |

## Configuration (env vars in `mcp_config.json`)

| Variable | Default |
|---|---|
| `AGY_PILOT_GROUP` / `AGY_PILOT_COLOR` | `Antigravity` / `blue` |
| `AGY_PILOT_PORT` | `38945` (change `BRIDGE_PORT` in `extension/background.js` to match) |
| `AGY_PILOT_BACKGROUND` | `1`; set `0` to bring agent tabs to the front |
| `AGY_PILOT_OUTPUT_DIR` | unset: `~/Videos/agy-in-chrome` and `~/Pictures/agy-in-chrome` |
| `AGY_PILOT_REC_WIDTH` / `AGY_PILOT_REC_QUALITY` / `AGY_PILOT_REC_BADGE` | `1280` / `70` / `1` |
| `AGY_PILOT_KEEP_FRAMES` | `0` |
| `AGY_FFMPEG` | `ffmpeg` on PATH |
| `AGY_CHROME_BROWSER_URL` | Optional remote-debugging fallback |

## Limits

- `chrome://` pages and the Chrome Web Store can't be scripted by extensions.
- If DevTools is already open on an agent tab, CDP features (trusted clicks, typing, recording, dialogs, logs) can't attach to it.
- Cross-origin iframes (e.g. embedded payment or captcha frames) appear as a single `iframe` element; interact with them by `x,y`.
- Console capture (`console.*`) starts the first time `pilot_logs` reads the console on a tab (earlier messages are replayed). It is not on from the start, because some bot checks detect it.
- Site permissions such as camera, microphone, location and notifications are not granted automatically. Doing that would change them for your whole browser, not just agent tabs.

## License

MIT
