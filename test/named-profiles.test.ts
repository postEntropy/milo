import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { BrowserProfiles } from '../src/core/browser-profiles.js'
import { AgentRuntime } from '../src/core/runtime.js'
import { FileSessionStore } from '../src/core/sessions/file-store.js'
import { ToolRegistry } from '../src/core/tools/registry.js'
import { browserProfileCommand } from '../src/gateways/commands.js'

const root = mkdtempSync(path.join(tmpdir(), 'milo-accounts-'))
const scope = { gateway: 'web', chatId: 'private' }
function build() {
  const browserProfiles = new BrowserProfiles({ profileDir: path.join(root, 'primary') }, path.join(root, 'accounts'))
  return new AgentRuntime({
    provider: { id: 'test', async *stream() { yield { type: 'done', finishReason: 'stop' } } },
    model: 'test', system: '', registry: new ToolRegistry(), cwd: root,
    memory: { list: async () => [], recall: async () => [] } as never,
    browser: browserProfiles.primary, browserProfiles,
    store: new FileSessionStore({ dir: path.join(root, 'sessions') }),
  })
}
afterEach(() => rmSync(root, { recursive: true, force: true }))

it('isolates account instances and rejects paths and symbolic links', () => {
  const profiles = build().browserProfiles!
  expect(profiles.get('work')).toBe(profiles.get('work'))
  expect(profiles.get('work')).not.toBe(profiles.get('home'))
  expect(profiles.get('work')).not.toBe(profiles.primary)
  for (const name of ['../work', 'default', 'x/y', '', 'A', 'a'.repeat(33)]) expect(() => profiles.get(name)).toThrow()
  mkdirSync(root, { recursive: true })
  symlinkSync(tmpdir(), path.join(root, 'accounts'))
  expect(() => profiles.get('work')).toThrow(/link/)
})

it('remembers a profile across restarts and lets a fork switch independently', async () => {
  const runtime = build()
  const session = await runtime.newSession(scope)
  const command = browserProfileCommand(runtime, session)
  expect(await command('profile work')).toContain('work')
  expect(await command('')).toContain('default, work')
  const reopened = build()
  const restored = await reopened.resumeSession(scope, session.id)
  expect(restored?.browserProfile).toBe('work')
  const fork = await reopened.forkSession(scope, session.id)
  expect(fork?.browserProfile).toBe('work')
  await browserProfileCommand(reopened, fork!)('profile default')
  expect(fork?.browserProfile).toBeUndefined()
  expect(restored?.browserProfile).toBe('work')
})
