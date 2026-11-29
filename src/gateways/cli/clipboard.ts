import { execFile } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export type ClipboardReadResult =
  | { ok: true; kind: 'image'; path: string }
  | { ok: true; kind: 'text'; text: string }
  | { ok: false; error: string }

const IMAGE_TYPES: ReadonlyArray<{ mime: string; ext: string }> = [
  { mime: 'image/png', ext: 'png' },
  { mime: 'image/jpeg', ext: 'jpg' },
  { mime: 'image/webp', ext: 'webp' },
  { mime: 'image/gif', ext: 'gif' },
]

const MAX_CLIPBOARD_BYTES = 55 * 1024 * 1024

function runBuffer(command: string, args: string[]): Promise<{ ok: true; stdout: Buffer } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    execFile(command, args, { encoding: 'buffer', maxBuffer: MAX_CLIPBOARD_BYTES, timeout: 5000 }, (err, stdout) => {
      if (err) {
        resolve({ ok: false, error: err.message })
        return
      }
      resolve({ ok: true, stdout })
    })
  })
}

async function saveTempImage(bytes: Buffer, ext: string): Promise<ClipboardReadResult> {
  if (bytes.length === 0) return { ok: false, error: 'Clipboard image is empty.' }
  const target = path.join(os.tmpdir(), `milo-paste-${Date.now()}.${ext}`)
  await writeFile(target, bytes)
  return { ok: true, kind: 'image', path: target }
}

async function readWaylandClipboard(): Promise<ClipboardReadResult> {
  const listed = await runBuffer('wl-paste', ['--list-types'])
  if (!listed.ok) return { ok: false, error: 'Clipboard is empty or wl-paste is unavailable.' }

  const types = listed.stdout.toString('utf8').split(/\r?\n/).map((line) => line.trim())
  const match = IMAGE_TYPES.find((candidate) => types.includes(candidate.mime))
  if (match) {
    const img = await runBuffer('wl-paste', ['--type', match.mime])
    if (!img.ok) return { ok: false, error: `Could not read clipboard image: ${img.error}` }
    return saveTempImage(img.stdout, match.ext)
  }

  const text = await runBuffer('wl-paste', ['--no-newline'])
  if (!text.ok) return { ok: false, error: 'Nothing to paste from clipboard.' }
  const value = text.stdout.toString('utf8')
  return value ? { ok: true, kind: 'text', text: value } : { ok: false, error: 'Clipboard is empty.' }
}

async function readX11Clipboard(): Promise<ClipboardReadResult> {
  const listed = await runBuffer('xclip', ['-selection', 'clipboard', '-t', 'TARGETS', '-o'])
  if (listed.ok) {
    const targets = listed.stdout.toString('utf8').split(/\r?\n/).map((line) => line.trim())
    const match = IMAGE_TYPES.find((candidate) => targets.includes(candidate.mime))
    if (match) {
      const img = await runBuffer('xclip', ['-selection', 'clipboard', '-t', match.mime, '-o'])
      if (!img.ok) return { ok: false, error: `Could not read clipboard image: ${img.error}` }
      return saveTempImage(img.stdout, match.ext)
    }
  }

  const text = await runBuffer('xclip', ['-selection', 'clipboard', '-o'])
  if (!text.ok) return { ok: false, error: 'Clipboard is empty or xclip is unavailable.' }
  const value = text.stdout.toString('utf8')
  return value ? { ok: true, kind: 'text', text: value } : { ok: false, error: 'Clipboard is empty.' }
}

async function readMacClipboard(): Promise<ClipboardReadResult> {
  const target = path.join(os.tmpdir(), `milo-paste-${Date.now()}.png`)
  const script = [
    `set outPath to POSIX file "${target}"`,
    'try',
    '  set imgData to the clipboard as «class PNGf»',
    '  set f to open for access outPath with write permission',
    '  set eof of f to 0',
    '  write imgData to f',
    '  close access f',
    '  return "ok"',
    'on error',
    '  return "no-image"',
    'end try',
  ].join('\n')
  const img = await runBuffer('osascript', ['-e', script])
  if (img.ok && img.stdout.toString('utf8').trim() === 'ok') {
    return { ok: true, kind: 'image', path: target }
  }

  const text = await runBuffer('pbpaste', [])
  if (!text.ok) return { ok: false, error: 'Nothing to paste from clipboard.' }
  const value = text.stdout.toString('utf8')
  return value ? { ok: true, kind: 'text', text: value } : { ok: false, error: 'Clipboard is empty.' }
}

/** Reads an image (saved to a temp file) or plain text from the system clipboard. */
export async function readClipboard(): Promise<ClipboardReadResult> {
  if (process.platform === 'darwin') return readMacClipboard()
  if (process.platform === 'linux') {
    if (process.env.WAYLAND_DISPLAY) return readWaylandClipboard()
    if (process.env.DISPLAY) return readX11Clipboard()
    return { ok: false, error: 'No display server (WAYLAND_DISPLAY or DISPLAY) is active.' }
  }
  return { ok: false, error: `Clipboard paste is not supported on ${process.platform}.` }
}
