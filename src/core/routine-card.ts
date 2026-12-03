import { formatWhen } from './time.js'

export interface CreatedRoutinePreview {
  name: string
  summary: string
  schedule?: string
  nextRun?: string
  destination?: string
  allow?: string
  silentNote?: string
  limitNote?: string
  prompt?: string
  routineId?: string
}

function readInputField(input: string | null | undefined, key: string): string | undefined {
  if (!input) return undefined
  const lines = input.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim()
    if (!trimmed.startsWith(`${key}:`)) continue
    const inline = trimmed.slice(key.length + 1).trim()
    if (inline) return inline
    const block: string[] = []
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j]!
      if (/^[a-zA-Z0-9_]+:\s*/.test(next) && !next.startsWith('  ')) break
      block.push(next.replace(/^ {2}/, ''))
    }
    const joined = block.join('\n').trim()
    return joined || undefined
  }
  return undefined
}

function formatDestination(raw: string, currentSessionId?: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed === 'none' || /^routines screen only$/i.test(trimmed)) return 'Routines screen only'
  const colon = trimmed.indexOf(':')
  if (colon > 0) {
    const gw = trimmed.slice(0, colon).toLowerCase()
    const id = trimmed.slice(colon + 1).trim()
    if (gw === 'web') {
      if (id && currentSessionId && id === currentSessionId) return 'This session'
      return 'Session'
    }
    if (gw === 'telegram') return id ? `Telegram (${id})` : 'Telegram'
    if (gw === 'discord') return id ? `Discord (${id})` : 'Discord'
  }
  const lower = trimmed.toLowerCase()
  if (lower === 'web') return 'This session'
  if (lower === 'telegram') return 'Telegram'
  if (lower === 'discord') return 'Discord'
  return trimmed
}

function formatNextRun(raw: string): string {
  const trimmed = raw.trim()
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(trimmed)
  if (!match) return trimmed
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]))
  if (Number.isNaN(date.getTime())) return trimmed
  return formatWhen(date.getTime(), 'absolute')
}

function parseResultDetails(rest: string, currentSessionId?: string): Omit<CreatedRoutinePreview, 'name' | 'summary' | 'prompt'> {
  let body = rest.trim()
  let routineId: string | undefined
  const idMatch = /\s+Id ([a-z0-9-]+);[\s\S]*$/i.exec(body)
  if (idMatch) {
    routineId = idMatch[1]
    body = body.slice(0, idMatch.index).trim()
  }

  let silentNote: string | undefined
  const silentPattern = /\.\s*(Stays silent when there is nothing to report)\.?$/i
  const silentMatch = silentPattern.exec(body)
  if (silentMatch) {
    silentNote = silentMatch[1]
    body = body.slice(0, silentMatch.index).trim()
  }

  let limitNote: string | undefined
  const limitPattern = /\.\s*(It stops itself after [^.]+)\.?$/i
  const limitMatch = limitPattern.exec(body)
  if (limitMatch) {
    limitNote = limitMatch[1]
    body = body.slice(0, limitMatch.index).trim()
  }

  body = body.replace(/\.$/, '').trim()

  let allow: string | undefined
  const allowMatch = /,\s*may use ([^.]+)$/i.exec(body)
  if (allowMatch) {
    allow = allowMatch[1]?.trim()
    body = body.slice(0, allowMatch.index).trim()
  }

  let destination: string | undefined
  const deliveredMatch = /,\s*delivered to (.+)$/i.exec(body)
  if (deliveredMatch) {
    destination = formatDestination(deliveredMatch[1] ?? '', currentSessionId)
    body = body.slice(0, deliveredMatch.index).trim()
  }

  let nextRun: string | undefined
  const nextMatch = /,\s*next (.+)$/i.exec(body)
  if (nextMatch) {
    nextRun = nextMatch[1] ? formatNextRun(nextMatch[1]) : undefined
    body = body.slice(0, nextMatch.index).trim()
  }

  const schedule = body || undefined
  return { schedule, nextRun, destination, allow, silentNote, limitNote, routineId }
}

function buildInputDetails(input: string | null | undefined): Omit<CreatedRoutinePreview, 'name' | 'summary' | 'prompt' | 'routineId'> {
  const every = readInputField(input, 'every')
  const at = readInputField(input, 'at')
  const days = readInputField(input, 'days')
  const dayOfMonth = readInputField(input, 'dayOfMonth')
  const month = readInputField(input, 'month')
  const gateway = readInputField(input, 'gateway')
  const allow = readInputField(input, 'allow')
  const silent = readInputField(input, 'silent')
  const limit = readInputField(input, 'limit')

  const scheduleParts: string[] = []
  if (every) scheduleParts.push(`Every ${every}`)
  else if (at) scheduleParts.push(`At ${at}`)
  if (days) scheduleParts.push(days)
  if (dayOfMonth) scheduleParts.push(`day ${dayOfMonth}`)
  if (month) scheduleParts.push(month)

  return {
    schedule: scheduleParts.join(', ') || undefined,
    destination: gateway ? formatDestination(gateway) : undefined,
    allow: allow || undefined,
    silentNote: silent === 'true' ? 'Stays silent when there is nothing to report' : undefined,
    limitNote: limit ? `Stops after ${limit} runs` : undefined,
  }
}

/** Extracts a created routine summary from a `routine` tool call for card display. */
export function extractCreatedRoutine(
  tool: {
    name: string
    text?: string
    input?: string | null
    result?: string | null
  },
  options?: { sessionId?: string },
): CreatedRoutinePreview | null {
  if (tool.name !== 'routine') return null

  const action = readInputField(tool.input, 'action')?.toLowerCase()
  const resultMatch = tool.result
    ? /^Created routine "([^"]+)" — ([\s\S]+)$/.exec(tool.result.trim())
    : null

  if (!resultMatch && action && action !== 'create') {
    return null
  }

  const inputName = readInputField(tool.input, 'name')
  const prompt = readInputField(tool.input, 'prompt')
  const strippedText = tool.text?.replace(/^Routine\s+(?:create\s+)?/i, '').trim() ?? ''

  let name = (resultMatch?.[1] ?? inputName ?? '').trim()
  if (!name && strippedText && strippedText.toLowerCase() !== 'create') {
    name = strippedText
  }
  if (!name) name = 'New routine'

  const details = resultMatch?.[2]
    ? parseResultDetails(resultMatch[2], options?.sessionId)
    : buildInputDetails(tool.input)

  const summaryParts = [
    details.schedule,
    details.nextRun ? `next ${details.nextRun}` : undefined,
    details.destination,
  ].filter(Boolean)

  return {
    name,
    summary: summaryParts.join(' · '),
    ...details,
    prompt,
  }
}
