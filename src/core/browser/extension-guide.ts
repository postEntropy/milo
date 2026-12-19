import { existsSync } from 'node:fs'
import path from 'node:path'
import { findInstallRoot } from '../version.js'
import {
  extensionBrowserLabel,
  extensionStatusLabel,
  type ExtensionStatus,
} from './extension-protocol.js'

export type ExtensionGuideStepId = 'install' | 'connect' | 'lend'

export interface ExtensionGuideStep {
  id: ExtensionGuideStepId
  label: string
  text: string
}

export function extensionGuide(web: { host: string; port: number }, status?: ExtensionStatus) {
  const folder = path.join(findInstallRoot(), 'extension')
  const host = web.host === '::1' || web.host === '::' ? '[::1]' : '127.0.0.1'
  return {
    folder: existsSync(path.join(folder, 'manifest.json')) ? folder : null,
    missing: 'Extension missing. Run milo update on the computer running Milo.',
    prerequisite: 'Enable Browser, save, then restart Milo to use a lent tab.',
    firefox: 'Open about:debugging → This Firefox → Load Temporary Add-on → select manifest.json.',
    firefoxNote: 'Firefox removes temporary add-ons on restart.',
    chromium: 'Open chrome://extensions → Developer mode → Load unpacked → select the folder.',
    steps: [
      {
        id: 'install',
        label: 'Install the extension',
        text: 'Load the extension folder in Firefox or Chromium on the computer running Milo.',
      },
      {
        id: 'connect',
        label: 'Connect to Milo',
        text: 'Open Milo Browser Bridge → Connection settings. Paste the Web token and choose Save & connect.',
      },
      {
        id: 'lend',
        label: 'Lend a tab',
        text: 'Open the site, then choose Lend this tab in the extension.',
      },
    ] satisfies ExtensionGuideStep[],
    address: `ws://${host}:${web.port}/browser-ext/ws`,
    ...(status ? { status } : {}),
  }
}

export type ExtensionGuide = ReturnType<typeof extensionGuide>
export { extensionBrowserLabel, extensionStatusLabel, type ExtensionStatus }
