import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { unzipSync } from 'fflate'
import { findInstallRoot } from '../version.js'
import {
  extensionBrowserLabel,
  isExtensionVersion,
  extensionStatusLabel,
  type ExtensionBrowser,
  type ExtensionLastSeen,
  type ExtensionStatus,
} from './extension-protocol.js'

export const FIREFOX_XPI_NAME = 'milo-browser-bridge.xpi'
export const FIREFOX_INSTALL_PATH = '/browser-ext/firefox.xpi'

export type ExtensionGuideStepId = 'install' | 'connect' | 'lend'

export interface ExtensionGuideStep {
  id: ExtensionGuideStepId
  label: string
  text: string
}

function newerVersion(available: string, installed: string): boolean {
  const parts = installed.split('.').map(Number)
  for (const [index, value] of available.split('.').map(Number).entries()) {
    const current = parts[index] ?? 0
    if (value !== current) return value > current
  }
  return false
}

export interface ExtensionRelease {
  status?: ExtensionStatus
  updateVersion?: string
  installedVersion?: string
  updateBrowser?: ExtensionBrowser
  bundledVersion?: string
  versionError?: string
}

function bundledVersion(file: string, firefox: boolean): string {
  const bytes = readFileSync(file)
  const manifest = firefox
    ? unzipSync(bytes, { filter: entry => entry.name === 'manifest.json' })['manifest.json']
    : bytes
  const { version } = JSON.parse(Buffer.from(manifest).toString('utf8'))
  if (!isExtensionVersion(version)) throw new Error('Invalid extension version')
  return version
}

function tryReadBundledVersion(folder: string, firefox: boolean): string | undefined {
  const file = path.join(folder, firefox ? FIREFOX_XPI_NAME : 'manifest.json')
  if (!existsSync(file)) return undefined
  try {
    return bundledVersion(file, firefox)
  } catch {
    return undefined
  }
}

function firefoxInstallNote(file: string): string {
  try {
    const version = bundledVersion(file, true)
    return newerVersion('0.1.4', version)
      ? `The signed Firefox build (${version}) predates sensitive field masking. Pause it on sensitive pages.`
      : 'Signed by Mozilla. Stays installed across restarts.'
  } catch {
    return 'Could not verify the bundled Firefox version. Run milo update before installing.'
  }
}

export function extensionRelease(
  status?: ExtensionStatus,
  lastSeen?: ExtensionLastSeen | null,
): ExtensionRelease {
  const folder = path.join(findInstallRoot(), 'extension')
  const active = status && status.state !== 'disconnected'
    ? { browser: status.browser, extensionVersion: status.extensionVersion }
    : undefined
  const effective = active ?? lastSeen ?? undefined

  if (!effective) {
    const bundled = tryReadBundledVersion(folder, true) ?? tryReadBundledVersion(folder, false)
    return { status, ...(bundled ? { bundledVersion: bundled } : {}) }
  }

  const firefox = effective.browser === 'firefox'
  const file = path.join(folder, firefox ? FIREFOX_XPI_NAME : 'manifest.json')
  if (!existsSync(file)) {
    return {
      status,
      updateBrowser: effective.browser,
      ...(effective.extensionVersion ? { installedVersion: effective.extensionVersion } : {}),
      versionError: 'Extension package missing. Run milo update.',
    }
  }
  try {
    const version = bundledVersion(file, firefox)
    // Only 0.1.0 and 0.1.1 shipped without an extension version in hello.
    const installed = effective.extensionVersion ?? '0.1.1'
    const update = newerVersion(version, installed)
    return {
      status,
      installedVersion: effective.extensionVersion,
      updateBrowser: effective.browser,
      bundledVersion: version,
      updateVersion: update ? version : undefined,
    }
  } catch {
    return {
      status,
      updateBrowser: effective.browser,
      ...(effective.extensionVersion ? { installedVersion: effective.extensionVersion } : {}),
      versionError: 'Could not read the bundled extension version.',
    }
  }
}

export function extensionGuide(
  web: { host: string; port: number },
  status?: ExtensionStatus,
  lastSeen?: ExtensionLastSeen | null,
) {
  const folder = path.join(findInstallRoot(), 'extension')
  const xpiPath = path.join(folder, FIREFOX_XPI_NAME)
  const hasSignedFirefox = existsSync(xpiPath)
  const host = web.host === '::1' || web.host === '::' ? '[::1]' : '127.0.0.1'
  return {
    folder: existsSync(path.join(folder, 'manifest.json')) ? folder : null,
    missing: 'Extension missing. Run milo update on the computer running Milo.',
    profileHelp: 'For separate sign-ins, pause Browser Bridge and run /browser profile work in a Session. Sign in once in a visible window. Use /browser profile default to switch back or /browser to list profiles and routine commands.',
    accessHelp: 'Milo uses your connected browser in private Sessions, one active tab at a time. In Firefox, enable "Access your data for all websites" in about:addons → Milo Browser Bridge → Permissions (or choose Allow site access in the popup). Pause stops access until you resume.',
    prerequisite: 'Enable Browser, save, then restart Milo to use the browser extension.',
    firefox: hasSignedFirefox
      ? 'Open the signed add-on in Firefox and choose Add once.'
      : 'Open about:debugging → This Firefox → Load Temporary Add-on → select manifest.json.',
    firefoxNote: hasSignedFirefox
      ? firefoxInstallNote(xpiPath)
      : 'Firefox removes temporary add-ons on restart.',
    ...(hasSignedFirefox ? { firefoxXpiPath: xpiPath, firefoxInstallUrl: FIREFOX_INSTALL_PATH } : {}),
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
        label: 'Use your signed-in browser',
        text: 'In a private Session, ask Milo to read the active page or open a URL. Choose Use this tab to switch tabs, or Pause to use Milo’s separate browser.',
      },
    ] satisfies ExtensionGuideStep[],
    address: `ws://${host}:${web.port}/browser-ext/ws`,
    ...extensionRelease(status, lastSeen),
  }
}

export type ExtensionGuide = ReturnType<typeof extensionGuide>
export { extensionBrowserLabel, extensionStatusLabel, type ExtensionStatus }
