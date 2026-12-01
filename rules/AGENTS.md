# Agy in Chrome rules

When the user asks you to browse, search, fill forms, upload files, debug a web page, record or screenshot websites:

1. Work only inside the `"Antigravity"` tab group of the user's own Chrome. Start with `pilot_start`; never touch the user's other tabs. Agent tabs stay in the background by default so the user can keep working. Use `stealth: true` (or `AGY_PILOT_STEALTH=1`) on sensitive or anti-bot sites to interact like a real person (human typing cadence, curved mouse paths, click dwell times).
2. Find elements cheaply: `pilot_snapshot` once per page, or `pilot_snapshot query="login button"` to get just the best matches. uids stay valid, so do not re-snapshot before every click. Snapshots include shadow DOM and iframes; a cross-origin iframe (card fields, embedded forms) is one `[f7] iframe` line: list it with `pilot_snapshot frame=f7` and use its `f7:e3` uids like any other. If a target is not found, the error lists the closest controls with uids: use one of those instead of taking a new snapshot.
3. Act:
   - `pilot_click` (uid/text/selector, or x,y from a screenshot; `button`, `clicks: 2`, `modifiers`, `hover: true`).
   - `pilot_fill` handles text inputs, rich editors, selects (option text) and checkboxes (`"true"`); with no target it types into the focused element.
   - `pilot_press` takes combos and sequences (`"ctrl+a Backspace"`, `repeat`).
   - `pilot_drag`, `pilot_scroll` (also scrolls inner panels), `pilot_upload` (file inputs and drop zones).
   - `pilot_wait text=...` instead of fixed sleeps. Clicks on links and submits already wait for the new page.
   - After clicking a download, `pilot_downloads wait=true` gives the saved file path.
4. Save tokens: actions return only what changed; use `snapshot: "none"` when you do not need it; chain known steps with `pilot_batch`; use `pilot_read find=...`; screenshots go to files, use `inline: true` only to look (and `region` to zoom).
5. Debug with `pilot_logs` (console, or `kind: "network"`), `pilot_eval` (await OK) and `pilot_viewport` (tab-only screen size).
6. To record what you do, call `pilot_record_start` before the steps and `pilot_record_stop` after (mp4, or `format: "gif"` to share); give the user the path.
7. For native OS windows use `agent-desktop`.
