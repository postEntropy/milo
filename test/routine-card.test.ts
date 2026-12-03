import { describe, expect, it } from 'vitest'
import { extractCreatedRoutine } from '../src/core/routine-card.js'

describe('routine creation card', () => {
  it('extracts structured schedule, destination, mode, prompt, and id from a created routine tool call', () => {
    const now = new Date()
    const pad = (n: number): string => String(n).padStart(2, '0')
    const todayLocal = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} 13:55`
    const routine = extractCreatedRoutine({
      name: 'routine',
      text: 'Routine create Omarchy RC3 updates',
      input: [
        'action: create',
        'name: Omarchy RC3 updates',
        'every: 1h',
        'gateway: web',
        'silent: true',
        'prompt:',
        '  Check the official Omarchy GitHub repository.',
      ].join('\n'),
      result: `Created routine "Omarchy RC3 updates" — every 1h, next ${todayLocal}, delivered to web:d1247bd4-b7f0-41bc-9d62-1a7e38eee2fd, may use shell_command, send_file. It stops itself after 5 runs. Stays silent when there is nothing to report. Id gentle-ferret-4; \`milo routines remove gentle-ferret-4\` removes it.`,
    }, { sessionId: 'd1247bd4-b7f0-41bc-9d62-1a7e38eee2fd' })

    expect(routine).toEqual({
      name: 'Omarchy RC3 updates',
      summary: 'every 1h · next Today, 13:55 · This session',
      schedule: 'every 1h',
      nextRun: 'Today, 13:55',
      destination: 'This session',
      allow: 'shell_command, send_file',
      limitNote: 'It stops itself after 5 runs',
      silentNote: 'Stays silent when there is nothing to report',
      prompt: 'Check the official Omarchy GitHub repository.',
      routineId: 'gentle-ferret-4',
    })
  })

  it('builds structured fields from input while the routine creation is still running', () => {
    const routine = extractCreatedRoutine({
      name: 'routine',
      text: 'Routine Weather check',
      input: 'name: Weather check\nevery: 2h\ngateway: none\nprompt: Check the forecast',
    })

    expect(routine).toEqual({
      name: 'Weather check',
      summary: 'Every 2h · Routines screen only',
      schedule: 'Every 2h',
      destination: 'Routines screen only',
      allow: undefined,
      limitNote: undefined,
      silentNote: undefined,
      prompt: 'Check the forecast',
    })
  })

  it('ignores list, update, and remove routine calls', () => {
    expect(extractCreatedRoutine({ name: 'routine', input: 'action: list', result: 'No routines yet.' })).toBeNull()
    expect(extractCreatedRoutine({ name: 'routine', input: 'action: remove\nid: calm-otter-7' })).toBeNull()
    expect(extractCreatedRoutine({ name: 'routine', input: 'action: update\nid: calm-otter-7' })).toBeNull()
    expect(extractCreatedRoutine({ name: 'task', input: 'name: Helper' })).toBeNull()
  })
})
