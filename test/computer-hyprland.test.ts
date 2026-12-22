import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DiscoveredWindow } from '../src/core/computer/types.js'

type ExecFileCallback = (error: Error | null, result?: { stdout: string; stderr: string }) => void
type ExecFileHandler = (
  file: string,
  args: readonly string[],
  options: { signal?: AbortSignal; timeout?: number; maxBuffer?: number },
  cb: ExecFileCallback,
) => void

const { execFileMock } = vi.hoisted(() => ({
  execFileMock: vi.fn<ExecFileHandler>(),
}))

vi.mock('node:child_process', () => ({
  execFile: execFileMock,
}))

import {
  focusHyprlandWindow,
  inspectHyprlandWindowWorkspace,
  sendHyprlandShortcut,
} from '../src/core/computer/hyprland-shortcut.js'

const WINDOW_ID_DECIMAL = '94567890123456'
const WINDOW_ADDR_HEX = `0x${BigInt(WINDOW_ID_DECIMAL).toString(16)}`

const SAMPLE_WINDOW: DiscoveredWindow = {
  windowId: WINDOW_ID_DECIMAL,
  pid: 4242,
  appName: 'Firefox',
  title: 'Example Page',
  bounds: { x: 100, y: 120, width: 1280, height: 800 },
  isOnScreen: true,
}

function makeExecError(
  message: string,
  extras: {
    name?: string
    code?: string | number
    killed?: boolean
    signal?: string | null
    stdout?: string
    stderr?: string
  } = {},
): Error {
  const err = new Error(message) as Error & Record<string, unknown>
  if (extras.name !== undefined) err.name = extras.name
  if (extras.code !== undefined) err.code = extras.code
  if (extras.killed !== undefined) err.killed = extras.killed
  if (extras.signal !== undefined) err.signal = extras.signal
  if (extras.stdout !== undefined) err.stdout = extras.stdout
  if (extras.stderr !== undefined) err.stderr = extras.stderr
  return err
}

function respondJson(cb: ExecFileCallback, value: unknown): void {
  cb(null, { stdout: JSON.stringify(value), stderr: '' })
}

describe('computer hyprland helpers', () => {
  let savedSignature: string | undefined

  beforeEach(() => {
    savedSignature = process.env.HYPRLAND_INSTANCE_SIGNATURE
    process.env.HYPRLAND_INSTANCE_SIGNATURE = 'test-hyprland-signature'
    execFileMock.mockReset()
  })

  afterEach(() => {
    if (savedSignature === undefined) {
      delete process.env.HYPRLAND_INSTANCE_SIGNATURE
    } else {
      process.env.HYPRLAND_INSTANCE_SIGNATURE = savedSignature
    }
  })

  describe('sendHyprlandShortcut', () => {
    it('classifies ENOENT and EACCES spawn errors as pre-send refusals', async () => {
      for (const code of ['ENOENT', 'EACCES'] as const) {
        execFileMock.mockImplementationOnce((_file, _args, _opts, cb) => {
          cb(makeExecError(`spawn hyprctl ${code}`, { code, killed: false, signal: null }))
        })

        const result = await sendHyprlandShortcut(SAMPLE_WINDOW, 'c', ['ctrl'])
        expect(result.ok).toBe(false)
        if (!result.ok) {
          expect(result.error).toContain('refused')
        }
      }
    })

    it('classifies unequivocal Hyprland dispatcher rejections as pre-send refusals', async () => {
      execFileMock.mockImplementationOnce((_file, _args, _opts, cb) => {
        cb(null, {
          stdout: 'warning: =[C]:-1: send_shortcut: window not found\n',
          stderr: '',
        })
      })
      const warnResult = await sendHyprlandShortcut(SAMPLE_WINDOW, 'k', ['ctrl'])
      expect(warnResult.ok).toBe(false)
      if (!warnResult.ok) {
        expect(warnResult.error).toContain('refused')
      }

      execFileMock.mockImplementationOnce((_file, _args, _opts, cb) => {
        cb(
          makeExecError('Command failed: hyprctl dispatch ...', {
            code: 7,
            stdout: 'error: expected a dispatcher\n',
            stderr: '',
          }),
        )
      })
      const exit7Result = await sendHyprlandShortcut(SAMPLE_WINDOW, 'k', ['ctrl'])
      expect(exit7Result.ok).toBe(false)
      if (!exit7Result.ok) {
        expect(exit7Result.error).toContain('refused')
      }

      execFileMock.mockImplementationOnce((_file, _args, _opts, cb) => {
        cb(null, { stdout: 'invalid dispatcher', stderr: '' })
      })
      const invalidResult = await sendHyprlandShortcut(SAMPLE_WINDOW, 'k', ['ctrl'])
      expect(invalidResult.ok).toBe(false)
      if (!invalidResult.ok) {
        expect(invalidResult.error).toContain('refused')
      }
    })

    it('treats timeouts, killed processes, abort errors, and ambiguous output as unverifiable rather than pre-send refusals', async () => {
      const failureCases: Array<Parameters<ExecFileHandler>[3] extends ExecFileCallback ? () => void : never> = [
        () =>
          execFileMock.mockImplementationOnce((_file, _args, _opts, cb) => {
            cb(makeExecError('Command timed out', { code: 'ETIMEDOUT', stdout: 'invalid dispatcher' }))
          }),
        () =>
          execFileMock.mockImplementationOnce((_file, _args, _opts, cb) => {
            cb(makeExecError('Command killed', { killed: true, signal: 'SIGTERM', stdout: 'invalid dispatcher' }))
          }),
        () =>
          execFileMock.mockImplementationOnce((_file, _args, _opts, cb) => {
            cb(makeExecError('The operation was aborted', { name: 'AbortError', code: 'ABORT_ERR' }))
          }),
        () =>
          execFileMock.mockImplementationOnce((_file, _args, _opts, cb) => {
            cb(null, { stdout: '', stderr: '' })
          }),
      ]

      for (const setup of failureCases) {
        setup()
        const result = await sendHyprlandShortcut(SAMPLE_WINDOW, 's', ['ctrl'])
        expect(result.ok).toBe(true)
        if (result.ok) {
          expect(result.outcome.effect).toBe('unverifiable')
          expect(result.outcome.completion).toBe('unknown')
          expect(result.outcome.uncertain).toBe(true)
          expect(result.outcome.error).toBeTruthy()
        }
      }
    })

    it('returns an unverifiable success outcome without error when hyprctl replies ok', async () => {
      execFileMock.mockImplementationOnce((_file, args, _opts, cb) => {
        expect(args[0]).toBe('dispatch')
        expect(args[1]).toContain('hl.dsp.send_shortcut')
        expect(args[1]).toContain(`address:${WINDOW_ADDR_HEX}`)
        cb(null, { stdout: 'ok\n', stderr: '' })
      })

      const result = await sendHyprlandShortcut(SAMPLE_WINDOW, 'Enter', ['ctrl', 'shift'])
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.outcome.effect).toBe('unverifiable')
        expect(result.outcome.route).toBe('hyprland_send_shortcut')
        expect(result.outcome.error).toBeUndefined()
      }
    })
  })

  describe('focusHyprlandWindow', () => {
    it('returns alreadyFocused without invoking dispatch when the target window is already active', async () => {
      execFileMock.mockImplementationOnce((_file, args, _opts, cb) => {
        expect(args).toEqual(['activewindow', '-j'])
        respondJson(cb, { address: WINDOW_ADDR_HEX.toUpperCase(), pid: SAMPLE_WINDOW.pid })
      })

      const result = await focusHyprlandWindow(SAMPLE_WINDOW)
      expect(result).toEqual({ ok: true, alreadyFocused: true })
      expect(execFileMock).toHaveBeenCalledTimes(1)
    })

    it('falls back to classic focuswindow when Lua dispatch fails, polls activewindow, and settles', async () => {
      const calls: string[][] = []
      let activeWindowChecks = 0

      execFileMock.mockImplementation((_file, args, _opts, cb) => {
        calls.push([...args])
        if (args[0] === 'activewindow') {
          activeWindowChecks += 1
          if (activeWindowChecks <= 2) {
            respondJson(cb, { address: '0xdeadbeef', pid: 999 })
          } else {
            respondJson(cb, { address: WINDOW_ADDR_HEX, pid: SAMPLE_WINDOW.pid })
          }
          return
        }
        if (args[0] === 'dispatch' && args[1]?.startsWith('hl.dsp.focus')) {
          cb(null, { stdout: 'error: lua focus unavailable\n', stderr: '' })
          return
        }
        if (args[0] === 'dispatch' && args[1] === 'focuswindow') {
          expect(args[2]).toBe(`address:${WINDOW_ADDR_HEX}`)
          cb(null, { stdout: 'ok\n', stderr: '' })
          return
        }
        cb(new Error(`Unexpected hyprctl args: ${args.join(' ')}`))
      })

      const result = await focusHyprlandWindow(SAMPLE_WINDOW)
      expect(result).toEqual({ ok: true })
      expect(calls.some((args) => args[0] === 'dispatch' && args[1]?.startsWith('hl.dsp.focus'))).toBe(true)
      expect(calls.some((args) => args[0] === 'dispatch' && args[1] === 'focuswindow')).toBe(true)
      expect(activeWindowChecks).toBeGreaterThanOrEqual(4)
    })

    it('exits promptly with ok: false when aborted during the focus settle delay', async () => {
      const controller = new AbortController()
      let activeWindowChecks = 0

      execFileMock.mockImplementation((_file, args, _opts, cb) => {
        if (args[0] === 'activewindow') {
          activeWindowChecks += 1
          if (activeWindowChecks === 1) {
            respondJson(cb, { address: '0x1111', pid: 111 })
            return
          }
          respondJson(cb, { address: WINDOW_ADDR_HEX, pid: SAMPLE_WINDOW.pid })
          setTimeout(() => controller.abort(), 10)
          return
        }
        if (args[0] === 'dispatch') {
          cb(null, { stdout: 'ok\n', stderr: '' })
          return
        }
        cb(new Error(`Unexpected hyprctl args: ${args.join(' ')}`))
      })

      const result = await focusHyprlandWindow(SAMPLE_WINDOW, controller.signal)
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('aborted')
      }
      expect(activeWindowChecks).toBe(2)
    })

    it('prevents dispatching focus when aborted during the initial activewindow pre-check', async () => {
      const controller = new AbortController()

      execFileMock.mockImplementation((_file, args, _opts, cb) => {
        if (args[0] === 'activewindow') {
          controller.abort()
          cb(makeExecError('The operation was aborted', { name: 'AbortError', code: 'ABORT_ERR' }))
          return
        }
        cb(new Error(`Unexpected hyprctl args: ${args.join(' ')}`))
      })

      const result = await focusHyprlandWindow(SAMPLE_WINDOW, controller.signal)
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toContain('aborted')
      }
      expect(execFileMock).toHaveBeenCalledTimes(1)
    })
  })

  describe('inspectHyprlandWindowWorkspace', () => {
    it('parses workspace ids, focus state, HiDPI scale, rotated transform, and bounds accurately', async () => {
      execFileMock.mockImplementation((_file, args, _opts, cb) => {
        switch (args[0]) {
          case 'activeworkspace':
            respondJson(cb, { id: 3 })
            return
          case 'activewindow':
            respondJson(cb, { address: '0x9999', pid: 1001 })
            return
          case 'clients':
            respondJson(cb, [
              {
                address: WINDOW_ADDR_HEX,
                pid: SAMPLE_WINDOW.pid,
                workspace: { id: 5 },
                monitor: 1,
                at: [200, 150],
                size: [1000, 700],
              },
            ])
            return
          case 'monitors':
            respondJson(cb, [
              {
                id: 1,
                x: 2560,
                y: 0,
                width: 2160,
                height: 3840,
                scale: 1.5,
                transform: 1,
              },
            ])
            return
          default:
            cb(new Error(`Unexpected hyprctl args: ${args.join(' ')}`))
        }
      })

      const info = await inspectHyprlandWindowWorkspace(SAMPLE_WINDOW)
      expect(info).toEqual({
        activeWorkspaceId: 3,
        windowWorkspaceId: 5,
        focused: false,
        differentWorkspace: true,
        monitorId: 1,
        monitorBounds: {
          x: 2560,
          y: 0,
          width: 2560,
          height: 1440,
        },
        windowBounds: {
          x: 200,
          y: 150,
          width: 1000,
          height: 700,
        },
      })
    })

    it('returns null when hyprctl fails or when windowId is not a valid numeric address', async () => {
      const invalidWindow: DiscoveredWindow = { ...SAMPLE_WINDOW, windowId: 'not-a-number' }
      expect(await inspectHyprlandWindowWorkspace(invalidWindow)).toBeNull()
      expect(execFileMock).not.toHaveBeenCalled()

      execFileMock.mockImplementation((_file, _args, _opts, cb) => {
        cb(makeExecError('hyprctl failed', { code: 'ENOENT' }))
      })
      expect(await inspectHyprlandWindowWorkspace(SAMPLE_WINDOW)).toBeNull()
    })
  })
})
