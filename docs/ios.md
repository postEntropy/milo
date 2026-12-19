# iOS

The phone is a native client of the same daemon, not a second backend. It reaches the very web gateway
the browser does and names its own kind in the handshake — `ios` — which is what tells the two apart,
and what makes a turn it starts a phone turn (`surfaceOf`, `src/core/session.ts`). So the sessions,
tools, memory, routines and settings are the install's own, seen from a pocket. The app is SwiftUI on
iOS 26 (Liquid Glass), lives in `ios/`, and reads the browser's wire
(`src/gateways/web/protocol.ts`); the two halves it can test without a device — the connection state
machine and the generated-interface arithmetic — are their own packages (`ios/Connection`,
`ios/GenUi`).

## Build & install

It is built and installed straight onto the device over the network with **xtool**; there is no
simulator and no Xcode project to open:

```bash
cd ios
xtool dev build   # compile the app here — the check that runs anywhere
xtool dev run     # build, install and launch it on the phone
```

`xtool dev build` is the check this machine can run; `xtool dev run` onto the device is the only proof
of the look, since the drawing is the phone's to settle.

## Features

What it draws, the way the browser does: **Chat** streams a turn — reasoning folded under its question,
one line per tool call with the result folded underneath, an Allow/Deny card and its countdown for a
confirmation, the queued count, and steer, queue and stop on the send control. A message can be edited
and said again, and a session's own id copied. **Sessions** is a drawer that reads the list afresh and
starts a new session; the **model picker** is searched by slug, display name and the daemon's shortened
label. **Routines** is a page of its own — run one now, pause or remove it, and read its run history as
the same thread the chat draws — with a **local reminder** set at each routine's next fire times,
because a closed phone cannot be reached any other way. **Crew**, **Analytics**, **Memory**, **Skills**,
**Folders**, and **Task lists** each have their own views, and any session can search saved sessions,
choose a folder from the chat bar to inspect its files, git changes and rules, or attach files via
clipboard paste and the system Share Sheet. **Settings** draws the install's own — the model, custom
providers, the theme and the GenUI toggle, memory, tools and web search, the skills, the MCP servers,
the permission mode, the connections, the reply notice, the daemon and Unpair. The **Panel** sits beside
the chat: the `panel` tool shows a document, a PDF, an HTML page or the **live browser** Milo is driving,
and it is interactive — which is where Milo hands over a login, a 2FA code or a payment it must not do
itself. A picture is the chat's, not the panel's. The phone draws a **generated interface** (the `genui`
fence in an answer) too, being one of the two surfaces that can (`canDraw`, `src/core/session.ts`).

The phone's own notices: **Notify when Milo replies** raises a local banner carrying the first of the
answer's words when the chat is not what is on screen, and a tap opens the session the notice names. A
send asks the system for a **continued task**, which keeps Milo on a slow answer past the screen for
minutes instead of the ~30 seconds a plain background hold buys; the system draws its own progress for
it and can end it under pressure. A real push would need an Apple Developer account and an APNs server,
so an answer that outlives even that is read on return, with no banner.

`milo serve --no-web` closes the phone's door with the browser's: the phone is a client of that server
and of nothing else. What it still lacks against the browser — session clear, the Email and
Google screens, and the settings the browser still has over it — has not been built yet.

## Pairing a phone

A browser you opened yourself holds the token in its URL. A phone is a different client, and is given
an identity of its own. `milo pair` opens a six-digit code — good for two minutes, used once — and
prints it **as a QR** (and in words, for a phone that cannot scan) with the addresses the machine
answers on; the app scans it (`ios/Sources/Milo/Screens/QRScanner.swift`) and redeems it at
`POST /pair/claim`, and is handed a token of its own, kept **hashed** in `~/.milo/devices.json` (`0600`),
never in the clear. That token opens the same gate the install's own does, and taking it back closes only
that device:

```bash
milo pair                  # print a QR and a code to give the app
milo devices               # the devices paired with this Milo
milo devices revoke <id>   # take one back — its token stops working at once
```

The QR is drawn here rather than by a package: `src/core/qr.ts` is the one symbol the product needs
(byte mode, level M, versions 1–6), and `test/qr.test.ts` checks it against structure and a
round-trip. A phone reaches the daemon over the network, so `web.host` has to name an address it can
use — the machine's tailnet or LAN one, or `0.0.0.0` — and not the loopback default; the QR is only
drawn when there is such an address. The daemon speaks plain http and ws, so the encryption is the
tailnet the phone and the machine already share, and `Info.plist` is what lets the app reach it by
address. `/pair/claim` is the one route that answers without a token; the code is what it spends
instead, and the tries are capped per address. The open code is written to `~/.milo/pairing.json`, which
is why the terminal that prints it and the daemon that redeems it can be two processes.
