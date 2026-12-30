#!/usr/bin/env node
/** Run Milo's real MCP stdio client + runAgent against the local benchmark fixture. */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { runAgent } from '../src/core/agent/loop.js'
import { McpClient } from '../src/core/mcp/client.js'
import { mcpToolName, mcpToolResult } from '../src/core/mcp/tools.js'
import { OpenAIProvider } from '../src/core/providers/openai.js'
import { ToolRegistry } from '../src/core/tools/registry.js'
import { z } from 'zod'

async function main() {
  const baseURL = process.env.MILO_NATIVE_BASE_URL
  const miloHome = process.env.MILO_HOME
  const text = process.argv.at(-1)
  if (!baseURL || !/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(baseURL) || !miloHome || !text) {
    throw new Error('Use scripts/bench-blood-m1112.py --stage 12 to run this fixture.')
  }
  const cfg = JSON.parse(readFileSync(path.join(miloHome, 'mcp.json'), 'utf8')) as {
    servers: Record<string, { command: string; args: string[]; env?: Record<string, string>; cwd?: string; enabled: boolean; readOnly: string[]; timeoutMs: number }>
  }
  const entry = cfg.servers.bench
  if (!entry) throw new Error('Missing bench MCP server in mcp.json')
  const client = new McpClient(
    { ...entry, env: entry.env ?? {}, readOnly: entry.readOnly ?? [] },
    { name: 'bench', cwd: miloHome },
  )
  try {
    await client.connect()
    const listed = await client.listTools()
    const tools = listed.map((t) => ({
      name: mcpToolName('bench', t.name),
      description: t.description ?? '',
      schema: z.record(z.string(), z.unknown()),
      rawParameters: t.inputSchema,
      readOnly: true,
      async execute(args: Record<string, unknown>) {
        const res = await client.callTool(t.name, args)
        return mcpToolResult('bench', t.name, res)
      },
    }))
    const registry = new ToolRegistry(tools)
    const provider = new OpenAIProvider({ id: 'bench', baseURL, apiKey: 'fixture-key' })
    const events = runAgent({
      provider,
      model: 'fixture',
      messages: [{ role: 'user', content: [{ type: 'text', text }] }],
      tools: registry.specs(),
      registry,
      context: { cwd: miloHome, confineTo: miloHome, signal: AbortSignal.timeout(15000) },
    })
    for await (const event of events) {
      if (event.type === 'text-delta') process.stdout.write(event.delta)
      if (event.type === 'error') throw new Error(event.message)
      if (event.type === 'tool-end' && event.isError) throw new Error(event.result)
    }
    process.stdout.write('\n')
  } finally {
    await client.close()
  }
}

void main()
