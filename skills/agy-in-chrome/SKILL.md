---
name: agy-in-chrome
description: >-
  Use when the user asks agy to browse Chrome visibly, search, fill forms,
  upload files, run multi-tab web tasks, record a tab to video or take
  screenshots, using the user's own Chrome and a dedicated "Antigravity" tab group.
---

# Agy in Chrome

Drives the user's own Chrome inside a blue `"Antigravity"` tab group. No second browser, no remote-debugging prompts.

## Setup check

If a tool says the extension is not connected, tell the user to load the `extension` folder of this plugin once via chrome://extensions > Developer mode > Load unpacked, then retry `pilot_start`.

## Loop

1. `pilot_start` (agent tabs stay behind the user's tabs; `background: false` to watch, `stealth: true` to interact like a real person).
2. `pilot_open` / `pilot_search` reuse the current agent tab; the result includes the page snapshot.
3. Find: `pilot_snapshot query="..."` for a few best matches (also searches cross-origin iframes), or a full snapshot once per page. An `[f7] iframe` line is a cross-origin frame: `pilot_snapshot frame=f7` lists its controls as `f7:e3` uids. A "Not found" error lists the closest controls; use one of those.
4. Act with `pilot_click` (also x,y, right/double click, hover), `pilot_fill` (inputs, editors, selects, checkboxes), `pilot_press` (combos), `pilot_drag`, `pilot_scroll`, `pilot_upload`, or several at once with `pilot_batch`. Each returns a diff.
5. Check with `pilot_wait text=...`, `pilot_read find=...` or `pilot_screenshot`. Debug with `pilot_logs` and `pilot_eval`.
6. Downloads: click the link, then `pilot_downloads wait=true` for the saved path.
7. Clean up with `pilot_close_tab` / `pilot_close_group`. Several agy windows can share one Chrome; each keeps its own tab and never closes another's.

## Recording and screenshots

- `pilot_record_start` records only the agent tab, from Chrome's own renderer, so it keeps working when the tab is behind other tabs or the user is doing something else. A REC badge shows in the page.
- `pilot_record_stop` encodes the video (mp4 with ffmpeg, `format: "gif"` for a shareable GIF, otherwise .avi) and returns its path.
- `pilot_screenshot` works on background tabs too: `fullPage`, `uid` (one element), `region` (zoom into [x0,y0,x1,y1]), `clean` (hide the cursor), `png`. Files go to `~/Pictures/agy-in-chrome`; videos to `~/Videos/agy-in-chrome`.

## Token rules

- One snapshot per page; uids stay stable, so reuse them.
- Prefer `viewportOnly`, `snapshot: "none"`, `pilot_batch`, `pilot_read find=`.
- Never ask for `inline` screenshots unless you must look at the page.
