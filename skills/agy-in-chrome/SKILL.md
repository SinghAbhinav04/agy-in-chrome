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

1. `pilot_start` (add `background: true` if the user keeps working while you act).
2. `pilot_open` / `pilot_search` to get a tab; the result already includes the page snapshot.
3. Act with `pilot_click`, `pilot_fill`, `pilot_upload`, `pilot_scroll`, `pilot_press`, or several at once with `pilot_batch`. Each returns a diff of what changed.
4. Check with `pilot_read find=...` or `pilot_screenshot`.
5. Clean up with `pilot_close_tab` / `pilot_close_group`.

## Recording and screenshots

- `pilot_record_start` records only the agent tab, from Chrome's own renderer, so it keeps working when the tab is behind other tabs or the user is doing something else. A REC badge shows in the page.
- `pilot_record_stop` encodes the video (mp4 with ffmpeg, otherwise .avi) and returns its path.
- `pilot_screenshot` works on background tabs too: `fullPage`, `uid` (one element), `clean` (hide the cursor), `png`. Files go to `~/Pictures/agy-in-chrome`; videos to `~/Videos/agy-in-chrome`.

## Token rules

- One snapshot per page; uids stay stable, so reuse them.
- Prefer `viewportOnly`, `snapshot: "none"`, `pilot_batch`, `pilot_read find=`.
- Never ask for `inline` screenshots unless you must look at the page.
