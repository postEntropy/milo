import { describe, expect, it } from 'vitest'
import { parseArgs } from '../src/bin/args.js'
import { validateArgs } from '../src/bin/dispatch.js'

describe('parseArgs', () => {
  it('defaults to the chat with nothing set', () => {
    expect(parseArgs([])).toEqual({
      command: 'chat',
      version: false,
      help: false,
      yolo: false,
      continueSession: false,
      noWeb: false,
      json: false,
      allow: [],
      unknownFlags: [],
    })
  })

  it('takes the command as the first bare word', () => {
    expect(parseArgs(['setup']).command).toBe('setup')
    expect(parseArgs(['model']).command).toBe('model')
    expect(parseArgs(['serve']).command).toBe('serve')
    expect(parseArgs(['nonsense']).command).toBe('nonsense')
  })

  it('does not mistake a flag for the command', () => {
    expect(parseArgs(['--help']).command).toBe('chat')
    expect(parseArgs(['-v']).version).toBe(true)
  })

  it('keeps unknown flags so dispatch can explain the valid options', () => {
    const args = parseArgs(['--banana'])
    expect(args.unknownFlags).toEqual(['--banana'])
    expect(validateArgs(args)).toContain('Valid options:')
  })

  it('reads the flags that take a value', () => {
    const args = parseArgs([
      '--provider',
      'openrouter',
      '--model',
      'anthropic/claude',
      '--mode',
      'auto',
      '--resume',
      'calm-otter-7',
    ])

    expect(args.provider).toBe('openrouter')
    expect(args.model).toBe('anthropic/claude')
    expect(args.mode).toBe('auto')
    expect(args.resume).toBe('calm-otter-7')
  })

  it('takes -m as the model and -c as continue', () => {
    const args = parseArgs(['-m', 'gpt-4o-mini', '-c'])
    expect(args.model).toBe('gpt-4o-mini')
    expect(args.continueSession).toBe(true)
  })

  it('treats --yolo as the mode shortcut', () => {
    expect(parseArgs(['--yolo']).yolo).toBe(true)
  })

  it('reads the web flags of serve', () => {
    const args = parseArgs(['serve', '--no-web', '--web-port', '8080'])
    expect(args.command).toBe('serve')
    expect(args.noWeb).toBe(true)
    expect(args.webPort).toBe(8080)
    expect(parseArgs(['serve']).noWeb).toBe(false)
    expect(parseArgs(['serve']).webPort).toBeUndefined()
  })

  it('leaves a flag with a missing value undefined instead of throwing, and records it for validation', () => {
    const model = parseArgs(['--model'])
    expect(model.model).toBeUndefined()
    expect(validateArgs(model)).toContain('Missing value for "--model"')
    const mode = parseArgs(['--mode'])
    expect(mode.mode).toBeUndefined()
    expect(validateArgs(mode)).toContain('Missing value for "--mode"')
    const port = parseArgs(['serve', '--web-port'])
    expect(port.webPort).toBeUndefined()
    expect(validateArgs(port)).toContain('Missing value for "--web-port"')
  })

  it('takes the bare words after run as the prompt', () => {
    const args = parseArgs(['run', '--project', 'milo', 'fix the tests'])
    expect(args.command).toBe('run')
    expect(args.project).toBe('milo')
    expect(args.prompt).toBe('fix the tests')
  })

  it('reads the run flags', () => {
    const args = parseArgs([
      'run',
      '--json',
      '--session',
      'calm-otter-7',
      '--allow',
      'shell_command,write_file',
      '--allow',
      'edit_file',
      'go',
    ])
    expect(args.json).toBe(true)
    expect(args.session).toBe('calm-otter-7')
    expect(args.allow).toEqual(['shell_command', 'write_file', 'edit_file'])
    expect(args.prompt).toBe('go')
  })

  it('reads a working folder', () => {
    expect(parseArgs(['--cwd', '/tmp/x']).cwd).toBe('/tmp/x')
  })
})

describe('validateArgs', () => {
  it('lets a resource command read its own flags', () => {
    expect(validateArgs(parseArgs(['update', '--rollback']))).toBeNull()
    expect(validateArgs(parseArgs(['update', '--verbose']))).toBeNull()
    expect(validateArgs(parseArgs(['chatgpt', 'login', '--device']))).toBeNull()
    expect(validateArgs(parseArgs(['chatgpt', 'login', '--new']))).toBeNull()
    expect(validateArgs(parseArgs(['routines', 'add', 'hi', '--every', '1h', '--gateway', 'none']))).toBeNull()
    expect(validateArgs(parseArgs(['google', 'connect', '--access', 'readonly']))).toBeNull()
    expect(validateArgs(parseArgs(['history', 'trim', '--older-than', '30', '--yes']))).toBeNull()
    expect(validateArgs(parseArgs(['log', '-f']))).toBeNull()
    expect(validateArgs(parseArgs(['projects', 'add', '/tmp', '--name', 'demo']))).toBeNull()
    expect(validateArgs(parseArgs(['skills', 'add', '--skill', 'x', '-y']))).toBeNull()
    expect(validateArgs(parseArgs(['chatgpt', 'login', '--banana']))).toContain('Unknown option')
  })

  it('checks the web port, and accepts one in range', () => {
    expect(validateArgs(parseArgs(['serve', '--web-port', '70000']))).toContain('Invalid --web-port')
    expect(validateArgs(parseArgs(['serve', '--web-port', 'nonsense']))).toContain('Invalid --web-port')
    expect(validateArgs(parseArgs(['serve', '--web-port', '8080']))).toBeNull()
    expect(validateArgs(parseArgs(['serve']))).toBeNull()
  })

  it('refuses both a project and a folder at once', () => {
    expect(validateArgs(parseArgs(['--project', 'milo', '--cwd', '/tmp']))).toContain(
      'Use one of --project or --cwd',
    )
    expect(validateArgs(parseArgs(['--project', 'milo']))).toBeNull()
  })

  it('checks the session a run names', () => {
    expect(validateArgs(parseArgs(['run', '--session', 'nope']))).toContain('Invalid session id')
    expect(validateArgs(parseArgs(['run', '--session', 'calm-otter-7']))).toBeNull()
  })
})
