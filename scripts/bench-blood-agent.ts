#!/usr/bin/env node
/** Run Milo's real agent loop against the local, two-tool benchmark fixture. */
import { runAgent } from '../src/core/agent/loop.js'
import { OpenAIProvider } from '../src/core/providers/openai.js'
import { listDirTool } from '../src/core/tools/list-dir.js'
import { readFileTool } from '../src/core/tools/read-file.js'
import { ToolRegistry } from '../src/core/tools/registry.js'

async function main() {
  const baseURL = process.env.MILO_NATIVE_BASE_URL
  const cwd = process.env.MILO_NATIVE_ROOT
  const text = process.argv[3]
  if (!baseURL || !/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(baseURL) || !cwd || !text) {
    throw new Error('Use scripts/bench-blood.py --agent to run this fixture.')
  }
  const registry = new ToolRegistry([readFileTool, listDirTool])
  const provider = new OpenAIProvider({ id: 'bench', baseURL, apiKey: 'fixture-key' })
  const events = runAgent({
    provider,
    model: 'fixture',
    messages: [{ role: 'user', content: [{ type: 'text', text }] }],
    tools: registry.specs(),
    registry,
    context: { cwd, confineTo: cwd, signal: AbortSignal.timeout(10000) },
  })
  for await (const event of events) {
    if (event.type === 'text-delta') process.stdout.write(event.delta)
    if (event.type === 'error') throw new Error(event.message)
    if (event.type === 'tool-end' && event.isError) throw new Error(event.result)
  }
  process.stdout.write('\n')
}

void main()
