import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  installShellCompletions,
  renderBashCompletion,
  renderPowerShellCompletion,
  renderZshCompletion,
  runCompletions,
} from '../src/bin/completions.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('milo completions', () => {
  it('renders a syntactically valid bash completion script with commands and subcommands', () => {
    const script = renderBashCompletion()
    expect(script).toContain('complete -F _milo_completions milo')
    expect(script).toContain('update')
    expect(script).toContain('service)')
    expect(script).toContain('install uninstall start stop restart status logs')
    execFileSync('bash', ['-n'], { input: script })
  })

  it('renders a zsh completion script with commands and subcommands', () => {
    const script = renderZshCompletion()
    expect(script).toContain('#compdef milo')
    expect(script).toContain("'update'")
    expect(script).toContain('compdef _milo milo')
  })

  it('renders a PowerShell completion script with commands and subcommands', () => {
    const script = renderPowerShellCompletion()
    expect(script).toContain("Register-ArgumentCompleter -Native -CommandName @('milo', 'milo.cmd')")
    expect(script).toContain("'update'")
    expect(script).toContain("'powershell'")
  })

  it('installs bash completion under XDG_DATA_HOME/bash-completion/completions/milo', () => {
    const dataHome = makeTempDir('milo-xdg-data-')
    const written = installShellCompletions({ platform: 'linux', xdgDataHome: dataHome, root: false })
    const expectedPath = path.join(dataHome, 'bash-completion', 'completions', 'milo')
    expect(written).toEqual([expectedPath])
    expect(existsSync(expectedPath)).toBe(true)
    expect(readFileSync(expectedPath, 'utf8')).toContain('complete -F _milo_completions milo')
  })

  it('installs PowerShell completion under MILO_HOME/completions/milo.ps1 on Windows', () => {
    const miloHome = makeTempDir('milo-win-comp-')
    const written = installShellCompletions({ platform: 'win32', miloHome })
    const expectedPath = path.join(miloHome, 'completions', 'milo.ps1')
    expect(written).toEqual([expectedPath])
    expect(existsSync(expectedPath)).toBe(true)
    expect(readFileSync(expectedPath, 'utf8')).toContain('Register-ArgumentCompleter')
  })

  it('rejects an unknown completions target with the valid ones', () => {
    const out: string[] = []
    const err: string[] = []
    const code = runCompletions(['completions', 'fish'], {
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    })
    expect(code).toBe(1)
    expect(err.join('\n')).toContain('bash, zsh, powershell, install')
  })
})
