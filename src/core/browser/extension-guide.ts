import { existsSync } from 'node:fs'
import path from 'node:path'
import { findInstallRoot } from '../version.js'

export function extensionGuide(web: { host: string; port: number }) {
  const folder = path.join(findInstallRoot(), 'extension')
  const host = web.host === '::1' || web.host === '::' ? '[::1]' : '127.0.0.1'
  return {
    folder: existsSync(path.join(folder, 'manifest.json')) ? folder : null,
    firefox: 'about:debugging → This Firefox → Load Temporary Add-on → manifest.json. Reload after restarting Firefox.',
    chromium: 'chrome://extensions → Developer mode → Load unpacked → select the folder.',
    steps: [
      { label: 'Connect', text: 'In Milo Browser Bridge, paste the token from Settings → Web, then choose Save & connect.' },
      { label: 'Share', text: 'Choose Lend this tab to let Milo act as you. Stop lending ends access.' },
    ],
    address: `ws://${host}:${web.port}/browser-ext/ws`,
  }
}

export type ExtensionGuide = ReturnType<typeof extensionGuide>
