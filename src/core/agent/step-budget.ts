import { NO_RUNNING_JOBS_NOTICE } from '../tools/jobs.js'
import { actsOnSomething } from '../tools/permission.js'
import type { ToolRegistry, ToolResult } from '../tools/index.js'

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)]))
  }
  return value
}

export class StepBudget {
  private rounds = 0
  private previous: string | undefined
  private repetitions = 0

  record(calls: { name: string; args: unknown }[], results: ToolResult[], registry: ToolRegistry): 'checkpoint' | 'warn' | 'stop' | undefined {
    const paired = calls.map((call, index) => ({ call, result: results[index] }))
    const complete = calls.length > 0 && calls.length === results.length && paired.every(({ result }) => result !== undefined)
    const waiting =
      complete &&
      paired.every(
        ({ call, result }) =>
          call.name === 'job_wait' &&
          !result?.isError &&
          result?.waited !== false &&
          result?.content !== NO_RUNNING_JOBS_NOTICE,
      )
    if (waiting) {
      this.previous = undefined
      this.repetitions = 0
      return undefined
    }

    this.rounds++
    const repeatable = complete && paired.every(({ call, result }) => {
      const tool = registry.get(call.name)
      return result && (result.isError || (tool && !tool.internal && !actsOnSomething(tool, call.args) && !result.images?.length && !result.previewImage))
    })
    const signature = repeatable
      ? JSON.stringify(paired.map(({ call, result }) => [call.name, stable(call.args), result?.isError === true, result?.content]))
      : undefined
    if (signature && signature === this.previous) this.repetitions++
    else this.repetitions = signature ? 1 : 0
    this.previous = signature

    if (this.repetitions >= 6) return 'stop'
    if (this.repetitions === 3) return 'warn'
    if (this.rounds % 75 === 0) return 'checkpoint'
    return undefined
  }
}
