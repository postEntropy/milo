import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { runAgent } from '../src/core/agent/loop.js'
import { sanitizeMessagesForPersistence } from '../src/core/computer/sanitize.js'
import type { StreamEvent } from '../src/core/providers/types.js'
import { FileSessionStore } from '../src/core/sessions/file-store.js'
import { ToolRegistry } from '../src/core/tools/registry.js'

const runs = 50
async function measure(label: string, task: () => unknown) {
  for (let i = 0; i < 5; i++) await task()
  const times: number[] = []
  for (let i = 0; i < runs; i++) {
    const start = performance.now()
    await task()
    times.push(performance.now() - start)
  }
  times.sort((a, b) => a - b)
  const percentile = (p: number) => times[Math.ceil(p * runs) - 1]!.toFixed(3).padStart(9)
  console.log(label.padEnd(34), percentile(0.5), percentile(0.95))
}

async function seed(store: FileSessionStore, size: number) {
  const record = await store.create()
  for (let i = 0; i < size; i++) {
    record.messages.push({
      role: i % 2 ? 'assistant' : 'user',
      content: [{ type: 'text', text: i + ' local benchmark'.repeat(32) }],
    })
  }
  await store.save(record, record.version)
  record.version++
  return record
}

async function sessions(dir: string) {
  const store = new FileSessionStore({ dir })
  for (const size of [20, 200, 2000]) {
    const record = await seed(store, size)
    await measure(`${size} sanitize`, () => sanitizeMessagesForPersistence(record.messages))
    await measure(`${size} load`, async () => {
      if ((await store.load(record.id))?.messages.length !== size) throw new Error('Incomplete load')
    })
    await measure(`${size} stringify, formatted`, () => JSON.stringify(record, null, 2))
    await measure(`${size} stringify, compact`, () => JSON.stringify(record))
    await measure(`${size} save including version check`, async () => {
      record.updatedAt++
      await store.save(record, record.version)
      record.version++
    })
    await measure(`${size} sanitize and save`, async () => {
      record.updatedAt++
      await store.save({ ...record, messages: sanitizeMessagesForPersistence(record.messages) }, record.version)
      record.version++
    })
  }
}

async function listing(dir: string) {
  const store = new FileSessionStore({ dir })
  for (let i = 0; i < 100; i++) await seed(store, 100)
  async function list(source: FileSessionStore) {
    if ((await source.list()).length !== 100) throw new Error('Incomplete list')
  }
  await measure('100 Sessions, new store', () => list(new FileSessionStore({ dir })))
  await measure('100 Sessions, cached summaries', () => list(store))
}

async function tools(cwd: string, concurrent: boolean) {
  let completed = 0
  const registry = new ToolRegistry([{
    name: 'read_sample',
    description: 'Simulate independent reads',
    schema: z.object({ index: z.number() }),
    readOnly: true,
    concurrent,
    async execute() {
      await delay(10)
      completed++
      return { content: 'ok' }
    },
  }])
  let first = true
  const provider = {
    id: 'scripted',
    async *stream(): AsyncGenerator<StreamEvent> {
      if (first) {
        first = false
        for (let index = 0; index < 10; index++) {
          yield { type: 'tool-call', id: String(index), name: 'read_sample', args: { index } }
        }
        yield { type: 'done', finishReason: 'tool_calls' }
      } else {
        yield { type: 'text', delta: 'done' }
        yield { type: 'done', finishReason: 'stop' }
      }
    },
  }
  for await (const event of runAgent({
    provider, model: 'scripted', registry, tools: registry.specs(),
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Read samples' }] }],
    context: { cwd, signal: new AbortController().signal },
  })) {
    if (event.type === 'error') throw new Error(JSON.stringify(event))
  }
  if (completed !== 10) throw new Error('Incomplete tool batch')
}

const root = mkdtempSync(join(tmpdir(), 'milo-runtime-'))
try {
  console.log(process.version, process.platform, process.arch, runs, 'samples after 5 warmups')
  console.log('Operation'.padEnd(34), '   p50 ms    p95 ms')
  await sessions(join(root, 'sessions'))
  await listing(join(root, 'list'))
  await measure('10 simulated 10ms reads, serial', () => tools(root, false))
  await measure('10 simulated 10ms reads, parallel', () => tools(root, true))
} finally {
  rmSync(root, { recursive: true })
}
