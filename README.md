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
- **Forms and uploads.** Fill React/Vue inputs, press keys, and attach files to `<input type=file>` without the OS file dialog.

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
| `pilot_navigate` / `pilot_select_tab` / `pilot_close_tab` / `pilot_close_group` | Tab control |
| `pilot_snapshot` | Interactive elements as `[uid]` lines (`viewportOnly` for fewer) |
| `pilot_click` / `pilot_fill` / `pilot_press` / `pilot_scroll` / `pilot_upload` | Actions; return only what changed |
| `pilot_batch` | Several actions in one call, one diff at the end |
| `pilot_read` | Page text, or only lines matching `find` |
| `pilot_eval` | Run JavaScript in the agent tab |
| `pilot_screenshot` | Save a screenshot (`fullPage`, `uid`, `clean`, `png`, `inline`) |
| `pilot_record_start` / `pilot_record_stop` | Background video recording of an agent tab |

## Token usage

Most of the cost of browser agents is page state sent back to the model. This module keeps it small:

| Where tokens go | What Agy in Chrome does |
|---|---|
| Tool schemas (sent every turn) | Short descriptions; rarely changed settings moved to env vars. 20 tools in ~7.6k chars, less than v1's 17 tools in ~7.9k. |
| Page snapshots | One short line per element (`[e12] a "Pricing" ->/pricing`), same-origin links shortened to paths, labels capped at 60 chars, default 60 elements, `viewportOnly` option. |
| After every action | **Diff instead of full snapshot.** uids stay stable on a page, so a click returns only changed and new elements, or `(no visible change)`. `fill` returns nothing by default. |
| Round trips | `pilot_batch` runs a known sequence (fill → fill → click) in one call with one diff at the end. |
| Reading pages | `pilot_read find="price,plan"` returns matching lines instead of 8k chars of page text. |
| Images | Screenshots are saved to disk and only the path is returned. `inline: true` sends a ≤1024px JPEG only when the model needs to look. |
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
- If DevTools is already open on an agent tab, CDP features (trusted clicks, recording, dialogs) can't attach to it.
- Site permissions such as camera, microphone, location and notifications are not granted automatically. Doing that would change them for your whole browser, not just agent tabs.

## License

MIT
