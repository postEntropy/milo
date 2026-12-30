#!/usr/bin/env node
/** Run Milo's real agent loop with write/edit/glob/grep/shell tools against the local benchmark fixture. */
import { runAgent } from '../src/core/agent/loop.js'
import { OpenAIProvider } from '../src/core/providers/openai.js'
import { editFileTool } from '../src/core/tools/edit-file.js'
import { globTool } from '../src/core/tools/glob.js'
import { grepTool } from '../src/core/tools/grep.js'
import { listDirTool } from '../src/core/tools/list-dir.js'
import { readFileTool } from '../src/core/tools/read-file.js'
import { ToolRegistry } from '../src/core/tools/registry.js'
import { shellTool } from '../src/core/tools/shell.js'
import { writeFileTool } from '../src/core/tools/write-file.js'

async function main() {
  const baseURL = process.env.MILO_NATIVE_BASE_URL
  const cwd = process.env.MILO_NATIVE_ROOT
  const text = process.argv.at(-1)
  if (!baseURL || !/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(baseURL) || !cwd || !text || text.startsWith('-')) {
    throw new Error('Use scripts/bench-blood-m678.py --stage 08 to run this fixture.')
  }
  const registry = new ToolRegistry([
    readFileTool,
    listDirTool,
    writeFileTool,
    editFileTool,
    globTool,
    grepTool,
    shellTool,
  ])
  const provider = new OpenAIProvider({ id: 'bench', baseURL, apiKey: 'fixture-key' })
  const events = runAgent({
    provider,
    model: 'fixture',
    messages: [{ role: 'user', content: [{ type: 'text', text }] }],
    tools: registry.specs(),
    registry,
    context: { cwd, confineTo: cwd, signal: AbortSignal.timeout(15000) },
  })
  for await (const event of events) {
    if (event.type === 'text-delta') process.stdout.write(event.delta)
    if (event.type === 'error') throw new Error(event.message)
    if (event.type === 'tool-end' && event.isError) throw new Error(event.result)
  }
  process.stdout.write('\n')
}

void main()
