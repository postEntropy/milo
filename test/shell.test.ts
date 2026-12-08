import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  encodePowerShell,
  shellTool,
  windowsElevateLauncherCommand,
  windowsElevateWrapperScript,
  windowsShellSpec,
} from '../src/core/tools/shell.js'

const ctx = { cwd: process.cwd(), signal: new AbortController().signal }

describe('shell_command', () => {
  it('runs a command and reports exit 0 with output', async () => {
    const result = await shellTool.execute({ command: 'echo hello' }, ctx)
    expect(result.content).toContain('exit 0')
    expect(result.content).toContain('hello')
    expect(result.isError).toBeFalsy()
  })

  it('reports a non-zero exit code', async () => {
    const result = await shellTool.execute({ command: 'exit 3' }, ctx)
    expect(result.content).toContain('exit 3')
  })

  it('runs in the current working directory by default', async () => {
    const result = await shellTool.execute({ command: 'pwd' }, ctx)
    expect(result.content).toContain(process.cwd())
  })

  it('is not read-only (needs confirmation)', () => {
    expect(shellTool.readOnly).toBe(false)
  })

  it('keeps the end of a long output, where the error is', async () => {
    // stdout is long enough to be truncated, and the failure lands in stderr.
    const command = `printf 'x%.0s' $(seq 1 30000); echo 'THE-ERROR' >&2; exit 1`
    const result = await shellTool.execute({ command }, ctx)

    expect(result.content).toContain('exit 1')
    expect(result.content).toContain('character(s) omitted')
    expect(result.content).toContain('THE-ERROR')
    expect(result.content.length).toBeLessThan(21_000)
  })

  it('leaves a short output untouched', async () => {
    const result = await shellTool.execute({ command: `echo short` }, ctx)
    expect(result.content).not.toContain('omitted')
  })

  it('refuses args.cwd outside a confined project folder', async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'milo-shell-'))
    const result = await shellTool.execute(
      { command: 'pwd', cwd: tmpdir() },
      { ...ctx, cwd: workspace, confineTo: workspace },
    )
    expect(result.isError).toBe(true)
    expect(result.content).toContain('outside')
  })
})

describe('windowsShellSpec', () => {
  it('defaults to PowerShell with UTF-8 encoding via -EncodedCommand', () => {
    const spec = windowsShellSpec('Get-Service "ssh-agent"')
    expect(spec.file).toBe('powershell.exe')
    expect(spec.args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-EncodedCommand'])
    expect(spec.args[3]).toBe(encodePowerShell('Get-Service "ssh-agent"'))

    const decoded = Buffer.from(spec.args[3]!, 'base64').toString('utf16le')
    expect(decoded).toContain('[Console]::OutputEncoding = [System.Text.Encoding]::UTF8')
    expect(decoded).toContain('Get-Service "ssh-agent"')
  })

  it('runs cmd with UTF-8 codepage when requested', () => {
    const spec = windowsShellSpec('dir /b', 'cmd')
    expect(spec).toEqual({
      file: 'cmd.exe',
      args: ['/d', '/s', '/c', 'chcp 65001 >nul && dir /b'],
    })
  })

  it('builds a UTF-8 wrapper script and RunAs launcher for elevated Windows runs', () => {
    const script = windowsElevateWrapperScript({
      command: "Add-WindowsCapability -Online -Name 'OpenSSH.Server~~~~0.0.1.0'",
      cwd: "C:\\Users\\leo's",
      logFile: 'C:\\Temp\\out.log',
      exitFile: 'C:\\Temp\\exit.code',
    })
    expect(script).toContain("Set-Location -LiteralPath 'C:\\Users\\leo''s'")
    expect(script).toContain('UTF8Encoding')
    expect(script).toContain("Add-WindowsCapability -Online -Name 'OpenSSH.Server~~~~0.0.1.0'")

    const launcher = windowsElevateLauncherCommand("C:\\Temp\\leo's\\run.ps1")
    expect(launcher).toContain('-Verb RunAs -Wait')
    expect(launcher).toContain("'C:\\Temp\\leo''s\\run.ps1'")
  })

  it('rejects elevate on non-Windows platforms', async () => {
    if (process.platform === 'win32') return
    const result = await shellTool.execute({ command: 'id', elevate: true }, ctx)
    expect(result.isError).toBe(true)
    expect(result.content).toContain('Windows')
  })
})
