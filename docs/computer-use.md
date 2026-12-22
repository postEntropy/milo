# Computer Use

Use Computer Use for a native app on the computer running Milo. For a website, start
with [Browser](browser.md). The browser can identify page controls directly and can
use a signed-in tab through the extension.

## Check the host

1. Open `milo setup` → **Tools → Computer Use**, enable it and choose **Check host status**.
   Save and start a new private Session on the same host.
2. Open Calculator and ask “Find Calculator and read its display without pressing any
   buttons.” Check the app and window title before approving access.
3. Ask “Press 7 once and tell me what the display shows.” This checks input separately
   from capture. If the result is unclear, ask for a fresh look before trying again.

## When something does not work

| What you see | What to do |
| --- | --- |
| Window missing | Make sure the app is open on Milo’s desktop. If several windows match, select the exact one by title. |
| AT-SPI ready but very few controls | The app may expose little accessibility information. Use a model with vision and check that window capture is available. |
| Missing or invalid screenshot | Take a fresh snapshot. Use named controls when available. Coordinates require a valid image (`screenshot_frame_valid`) of the same window. |
| `NO_AT_BRIDGE=1` / empty controls | That app disabled AT-SPI. Relaunch it without `NO_AT_BRIDGE=1` (or via `computer_open`), or use vision and `zoom`. |
| XWayland (`client_xwayland`) | Hyprland background input only targets native Wayland surfaces. Prefer AT-SPI refs/`menu` actions, or explicitly allow `foreground`. |
| Electron/Chromium (`client_not_bound`) | These apps only bind the user's seat. Prefer `browser_*` tools for web pages, AT-SPI refs, or explicitly allow `foreground`. |
| Qt 6 keys (`client_drops_background_keys`) | Qt 6 accepts background clicks/scrolls but drops background keys. Use `type` on an editable ref (`set_value`), `menu`, or explicitly allow `foreground`. |
| Popup or dialog holds focus | Inspect the reported popup/dialog with `computer_snapshot({ window_id })` before acting again. |
| Background input unavailable | Try an accessible button, editable field, or `menu` path. If you want the window brought forward, explicitly allow foreground input. |
| Stale element reference | Inspect the refreshed window before deciding whether to click a fresh ref. Milo can retry typing or scrolling once if the driver reports that input never started and exactly one matching control remains. |
| Stale target | The desktop backend could not verify the target. Inspect the updated window and prefer an accessibility action. Never replay the click automatically. |
| Target busy | Finish interacting with the window, then ask Milo to inspect it. Check whether the action already happened before retrying. |
| Unverified result | A dispatched click or Hyprland shortcut can still work. Read the new state before repeating it, especially for toggles or submissions. |
| Window changed or closed | Ask Milo to list windows again and approve the intended one. |

On Hyprland, **Check host status** reports whether the plugin can deliver background
input. **Ask Milo for help** or `/computer setup` offers guidance for supported setup
problems. A ready plugin can still refuse input to a busy window. The accessibility
tree, screenshot capture and background input are separate capabilities.

Run `npm run bench:computer` to check host probes and controlled reliability
scenarios (action evidence, HiDPI geometry, stale-click refresh, and zero
duplicate clicks).
