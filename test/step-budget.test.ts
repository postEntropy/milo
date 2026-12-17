import { describe, expect, it } from 'vitest'
import { StepBudget } from '../src/core/agent/step-budget.js'
import { NO_RUNNING_JOBS_NOTICE } from '../src/core/tools/jobs.js'
import type { ToolRegistry, ToolResult } from '../src/core/tools/index.js'

const registry = {
  get: (name: string) => ({
    name,
    readOnly: name === 'read_file' || name === 'view_image' || name === 'job_wait',
    internal: name === 'remember',
  }),
} as unknown as ToolRegistry

function round(
  budget: StepBudget,
  name: string,
  content: string,
  options: { error?: boolean; args?: unknown; images?: ToolResult['images']; previewImage?: ToolResult['previewImage']; waited?: boolean } = {},
) {
  const call = { name, args: options.args ?? {} }
  const result: ToolResult = {
    content,
    isError: options.error,
    images: options.images,
    previewImage: options.previewImage,
    waited: options.waited,
  }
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

  it('treats job_wait with no running jobs or waited=false as a repeated no-op instead of an active wait', () => {
    const budget = new StepBudget()
    expect(Array.from({ length: 6 }, () => round(budget, 'job_wait', NO_RUNNING_JOBS_NOTICE)))
      .toEqual([undefined, undefined, 'warn', undefined, undefined, 'stop'])

    const settledBudget = new StepBudget()
    expect(Array.from({ length: 6 }, () => round(settledBudget, 'job_wait', 'done', { waited: false })))
      .toEqual([undefined, undefined, 'warn', undefined, undefined, 'stop'])
  })

  it('resets repetition when an action or its output changes', () => {
    const budget = new StepBudget()
    round(budget, 'read_file', 'a')
    round(budget, 'read_file', 'a')
    expect(round(budget, 'read_file', 'b')).toBeUndefined()
    expect(round(budget, 'read_file', 'a', { args: { path: 'other' } })).toBeUndefined()
  })

  it('does not mistake successful mutations, internal tools, or visual observations for no progress', () => {
    const budget = new StepBudget()
    for (let i = 0; i < 6; i++) expect(round(budget, 'write_file', 'done')).toBeUndefined()
    for (let i = 0; i < 6; i++) expect(round(budget, 'remember', 'saved')).toBeUndefined()
    for (let i = 0; i < 6; i++) {
      expect(round(budget, 'view_image', 'image', { images: [{ mimeType: 'image/png', data: 'image' }] })).toBeUndefined()
    }
    for (let i = 0; i < 6; i++) {
      expect(
        round(budget, 'view_image', 'frame', {
          previewImage: { mimeType: 'image/png', data: 'image', width: 100, height: 100 },
        }),
      ).toBeUndefined()
    }
  })
})
