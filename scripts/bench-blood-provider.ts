#!/usr/bin/env node
/** Text-only counterpart to the direct Blood client. Bundle before measuring startup. */
import { OpenAIProvider } from '../src/core/providers/openai.js'

async function main() {
  const baseURL = process.env.MILO_NATIVE_BASE_URL
  const text = process.argv[3]
  if (!baseURL || !/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(baseURL) || !text) {
    throw new Error('Run this local fixture through scripts/bench-blood.py --native.')
  }
  const provider = new OpenAIProvider({ id: 'bench', baseURL, apiKey: 'fixture-key' })
  const events = provider.stream({
    model: 'fixture',
    messages: [{ role: 'user', content: [{ type: 'text', text }] }],
  })
  for await (const event of events) {
    if (event.type === 'text') process.stdout.write(event.delta)
  }
  process.stdout.write('\n')
}

void main()
