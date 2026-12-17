import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { expect, it } from 'vitest'

it('groups commands and shows the active installation paths in plain redirected help', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'milo-help-'))
  try {
    const help = execFileSync(process.execPath, ['--import', 'tsx', 'src/bin/cli.ts', '--help'], {
      encoding: 'utf8',
      env: { ...process.env, MILO_HOME: home },
    })
    expect(help).toBe(stripVTControlCharacters(help))
    expect(help).toMatch(/Sessions.*milo --continue.*Models and permissions.*milo setup/s)
    expect(help).toMatch(/Maintenance.*milo update.*--rollback/s)
    for (const file of ['config.yml', 'sessions', 'auth.json']) {
      expect(help).toContain(path.join(home, file))
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
