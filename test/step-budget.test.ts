import { describe, expect, it } from 'vitest'
import { StepBudget } from '../src/core/agent/step-budget.js'
import type { ToolRegistry, ToolResult } from '../src/core/tools/index.js'

const registry = { get: (name: string) => ({ name, readOnly: name === 'read_file' || name === 'view_image' || name === 'job_wait' }) } as unknown as ToolRegistry

function round(budget: StepBudget, name: string, content: string, options: { error?: boolean; args?: unknown; images?: ToolResult['images'] } = {}) {
  const call = { name, args: options.args ?? {} }
  const result: ToolResult = { content, isError: options.error, images: options.images }
  return budget.record([call], [result], registry)
}

describe('step budget', () => {
  it('checks in every 75 working rounds without counting successful waits', () => {
    const budget = new StepBudget()
    for (let i = 0; i < 74; i++) {
      expect(round(budget, 'write_file', 'done')).toBeUndefined()
      expect(round(budget, 'job_wait', 'running')).toBeUndefined()
    }
    expect(round(budget, 'write_file', 'done')).toBe('checkpoint')
  })

  it('starts a fresh observation sequence after a successful wait', () => {
    const budget = new StepBudget()
    for (let i = 0; i < 6; i++) {
      expect(round(budget, 'read_file', 'pending')).toBeUndefined()
      expect(round(budget, 'job_wait', 'done')).toBeUndefined()
    }
  })

  it('warns and stops repeated identical errors', () => {
    const budget = new StepBudget()
    expect(Array.from({ length: 6 }, () => round(budget, 'write_file', 'denied', { error: true })))
      .toEqual([undefined, undefined, 'warn', undefined, undefined, 'stop'])
  })

  it('warns and stops repeated observations without progress', () => {
    const budget = new StepBudget()
    expect(Array.from({ length: 6 }, () => round(budget, 'read_file', 'unchanged')))
      .toEqual([undefined, undefined, 'warn', undefined, undefined, 'stop'])
  })

  it('resets repetition when an action or its output changes', () => {
    const budget = new StepBudget()
    round(budget, 'read_file', 'a')
    round(budget, 'read_file', 'a')
    expect(round(budget, 'read_file', 'b')).toBeUndefined()
    expect(round(budget, 'read_file', 'a', { args: { path: 'other' } })).toBeUndefined()
  })

  it('does not mistake successful mutations or image observations for no progress', () => {
    const budget = new StepBudget()
    for (let i = 0; i < 6; i++) expect(round(budget, 'write_file', 'done')).toBeUndefined()
    for (let i = 0; i < 6; i++) {
      expect(round(budget, 'view_image', 'image', { images: [{ mimeType: 'image/png', data: 'image' }] })).toBeUndefined()
    }
  })
})
