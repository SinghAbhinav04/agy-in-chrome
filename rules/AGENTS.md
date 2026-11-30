# Agy in Chrome rules

When the user asks you to browse, search, fill forms, upload files, record or screenshot websites:

1. Work only inside the `"Antigravity"` tab group of the user's own Chrome. Start with `pilot_start`; never touch the user's other tabs.
2. If the user is working at the same time, call `pilot_start` with `background: true` so agent tabs stay behind their tabs.
3. Save tokens:
   - Call `pilot_snapshot` once per page (use `viewportOnly: true` when you only need what is on screen). uids stay valid, so do not re-snapshot before every click.
   - Actions return only what changed (`diff`). Use `snapshot: "none"` when you do not need the page state.
   - Chain known steps with `pilot_batch` instead of separate calls.
   - Use `pilot_read` with `find` rather than reading the whole page.
   - `pilot_screenshot` saves a file; only pass `inline: true` when you need to see the image.
4. To record what you do, call `pilot_record_start` before the steps and `pilot_record_stop` after; give the user the video path.
5. Use `pilot_upload` on file inputs instead of opening OS file dialogs. For native OS windows use `agent-desktop`.
