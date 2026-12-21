# Browser Extension

The Milo Browser Bridge is an opt-in, **Firefox-first** (and Chromium-compatible) WebExtension that connects your signed-in browser to Milo without closing your browser, copying a profile, or exposing remote debugging.

Milo's isolated Chromium browser ([docs/browser.md](browser.md)) is used when the extension is disconnected or paused, and for non-interactive runs. Ensure **Browser** is enabled in Milo (`milo setup` → **Tools** → **Browser**, or `"browser": { "enabled": true }`) so the `browser_*` tools are registered.

## Get the extension

The official installer includes the extension. For an older installation, run `milo update`.
The bundled signed Firefox add-on is still 0.1.3. Until a new signature is available, pause it for sensitive forms and use the isolated browser. The unpacked 0.1.4 source includes field masking.

Open **Tools → Browser → Lend a tab** in `milo setup` or in Settings on the web or iPhone.
The guide shows the extension folder on the computer running Milo. On the web, choose
**Copy path** to paste it into the browser’s file picker. Install the extension on that computer.

For a source checkout, use the [extension folder](../extension/). If your package omits it,
extract the repository ZIP from GitHub using **Code → Download ZIP** and use its `extension`
folder. No build step is needed. Keep the folder in place while using it.

## Install in Firefox 121 or later

Open **Tools → Browser → Lend a tab** in Milo Web and click **Install in Firefox**. Choose **Add** once in Firefox — the add-on is signed by Mozilla (unlisted) and stays installed across restarts.

With the extension connected, **Settings → Tools → Browser → Lend a tab** shows
**Update available** when Milo includes a newer signed version. Open Milo Web in Firefox
on the computer running Milo, choose **Update to** followed by the version number and
confirm in Firefox. The notice clears when the updated extension reconnects. Updating
can end an active loan, so lend the tab again if needed.

From a terminal, you can also open the bundled package directly:

```bash
firefox extension/milo-browser-bridge.xpi
```

To load the unpacked source instead during development, open `about:debugging` → **This Firefox** → **Load Temporary Add-on…** and pick `extension/manifest.json`.

## Load in Chromium 121 or later

Open `chrome://extensions`, enable **Developer mode**, choose **Load unpacked**, and select the `extension/` directory. Chromium uses the Manifest V3 service worker. Firefox uses the background scripts in the same manifest.

## Connect and lend a tab

1. Start Milo's web server (`milo serve` or `milo web`), which listens on `127.0.0.1:7717` by default.
2. Copy the local token from the `/?t=<token>` URL printed by `milo serve` (or from Settings).
3. Click the **Milo Browser Bridge** toolbar icon, open **Connection settings**, confirm the URL (`ws://127.0.0.1:7717/browser-ext/ws`), paste the token, and click **Save & connect**.
4. Wait for the status dot to show **Connected**.
5. Once **Connected**, you do not need to lend a tab first. In a private interactive Milo Session:
   - `browser_open` opens a new tab (or reuses the active attached tab).
   - `browser_snapshot` attaches to the currently active `http(s)` tab.
   - Use **Pause** in the extension popup to fall back to Milo's isolated browser at any time, or **Use this tab** / **Release tab** to switch or detach manually.

Use `ws://[::1]:7717/browser-ext/ws` when the server listens on IPv6 loopback. The default IPv4 address and `localhost` also work when the server listens there.

While connected and not paused, interactive private Milo Sessions route `browser_open`, `browser_snapshot`, `browser_screenshot`, and `browser_act` to the extension. Permissions follow your Session mode: in **Ask** mode `browser_act` asks (with **Allow for session**), and in **YOLO** mode it runs directly. Navigating away from `http(s)` or choosing **Release tab** detaches the active tab immediately.

Allow the extension to access all sites so it can follow links and redirects in the lent tab.
In Firefox, open `about:addons` → **Milo Browser Bridge** → **Permissions** and enable **Access your data for all websites**, or choose **Allow site access** in the extension popup.
The browser grants this permission to the extension across sites. Milo operates on one attached tab at a time, and only on HTTP and HTTPS pages. Opening a link in a separate tab
does not lend that tab. If the badge changes to **!**, check the extension's site permissions
and lend the tab again on a supported page.

Keep the lent tab active in its window during screenshots. Milo discards the image if the active tab changes during capture. If an action loses its reply, check the page before trying again. The extension only retries read requests automatically.

## Security boundary

- **Loopback only:** `/browser-ext/ws` accepts connections only from `127.0.0.1` / `::1`, requires the Milo token (or a valid paired device token), and rejects web page and opaque origins (`http://`, `https://`, `null`).
- **Connection policy:** Chromium ignores IPv6 literals in CSP host lists. The background script validates the parsed WebSocket URL against `127.0.0.1`, `localhost`, and `[::1]` before adding the token. CSP limits connections to WebSockets in the background and blocks direct connections from the popup.
- **One tab at a time:** When connected and unpaused, Milo can attach automatically. **Release tab** ends the current attachment. Choose **Pause** to prevent automatic attachment.
- **Interactive private Sessions only:** Routines, headless `milo run`, delegated subagents, Plan mode, and shared chats cannot access a lent tab and fall back to Milo's isolated browser.
- **Sensitive fields and uploads:** Password, card, and one-time-code fields keep Milo's one-time confirmation prompt in `browser_act`. Local file `upload` is explicitly refused on lent tabs because content scripts cannot assign local file paths to `<input type="file">`.
- **No profile tampering:** Milo never enables `browser.cdpUrl` automatically or edits your Firefox profile.

## Browser integration check

Run `node scripts/check-extension.mjs` with Chromium on PATH or set `CHROMIUM` to a test executable that allows unpacked extensions. For Firefox, install Mozilla's `web-ext` CLI on PATH and run `FIREFOX=/path/to/firefox node scripts/check-extension.mjs`.

The check uses two local tabs in a fresh profile and a temporary extension copy with the original manifest. It checks a real screenshot, rejection of an inactive tab, a tab switch during capture, a lost click reply, and navigation between different hosts followed by a snapshot. It does not exercise the toolbar permission prompt.

Set `MILO_CHECK_HOST` to `127.0.0.1` (default), `localhost`, or `[::1]` to test each destination. The IPv6 check binds the test server only to IPv6 loopback.
