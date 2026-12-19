# Browser Extension

The Milo Browser Bridge is an opt-in, **Firefox-first** (and Chromium-compatible) WebExtension that lets you lend **one signed-in browser tab** to Milo without closing your browser, copying a profile, or exposing remote debugging.

Milo's isolated Chromium browser ([docs/browser.md](browser.md)) remains the default for public links and site testing. Ensure **Browser** is enabled in Milo (`milo setup` → **Tools** → **Browser**, or `"browser": { "enabled": true }`) so the `browser_*` tools are registered.

## Load in Firefox

The `extension/` folder is zero-build plain JavaScript and Manifest V3:

1. Open `about:debugging` in Firefox.
2. Select **This Firefox**.
3. Click **Load Temporary Add-on…** and pick `extension/manifest.json`.

## Connect and lend a tab

1. Start Milo's web server (`milo serve` or `milo web`), which listens on `127.0.0.1:7717` by default.
2. Copy the local token from the `/?t=<token>` URL printed by `milo serve` (or from Settings).
3. Click the **Milo Browser Bridge** toolbar icon, open **Connection settings**, confirm the URL (`ws://127.0.0.1:7717/browser-ext/ws`), paste the token, and click **Save & connect**.
4. Wait for the status dot to show **Connected**.
5. Switch to the signed-in `http(s)` tab you want to share and click **Lend this tab**. The toolbar badge changes to **ON**.

While a tab is lent, interactive private Milo Sessions route `browser_open`, `browser_snapshot`, `browser_screenshot`, and `browser_act` to that tab. Click **Stop lending**, close the tab, or navigate away from `http(s)` to revoke access immediately.

If a cross-origin navigation drops Firefox's temporary `activeTab` grant, click **Lend this tab** again to re-attach.

## Security boundary

- **Loopback only:** `/browser-ext/ws` accepts connections only from `127.0.0.1` / `::1`, requires the Milo token (or a valid paired device token), and rejects web page and opaque origins (`http://`, `https://`, `null`).
- **One tab at a time:** Only the tab where you explicitly clicked **Lend this tab** is accessible. Lending a second tab replaces and clears the previous lease.
- **Interactive private Sessions only:** Routines, headless `milo run`, delegated subagents, Plan mode, and shared chats cannot access a lent tab and fall back to Milo's isolated browser.
- **Sensitive fields and uploads:** Password, card, and one-time-code fields keep Milo's one-time confirmation prompt in `browser_act`. Local file `upload` is explicitly refused on lent tabs because content scripts cannot assign local file paths to `<input type="file">`.
- **No profile tampering:** Milo never enables `browser.cdpUrl` automatically or edits your Firefox profile.
