import { useEffect, useState } from 'react'
import type { AnalyticsEvent, AnalyticsReport, AnalyticsSeries, AnalyticsTurnsReport, SessionTraceReport, SessionTraceTurn } from '../../../src/core/analytics.js'
import { formatWhen } from '../../../src/core/time.js'
import { shortModel } from '../../../src/gateways/model-label.ts'
import { formatTokens } from '../../../src/util/format.ts'
import { api } from '../lib/api.js'
import { useCopy } from '../lib/clipboard.js'
import { useDebouncedValue } from '../lib/hooks.js'
import { message } from '../lib/format.js'
import { Icon } from '../ui/Icons.js'
import { PageHeader } from '../ui/PageHeader.js'
import { Select } from '../ui/Select.js'
import { WaitLine } from '../ui/WaitLine.js'

export interface AnalyticsSessionTarget {
  id: string
  label: string
}

type Detail = { event: Record<string, unknown>; related: Array<{ id: string; event: Record<string, unknown> }> }

const number = (value: number) => new Intl.NumberFormat().format(value)
const duration = (ms: number) => ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`

const EVENT_LABELS: Record<string, string> = {
  'model.request': 'Model',
  'embedding.request': 'Embedding',
  'tool.call': 'Tool',
  turn: 'Turn',
  'classifier.request': 'Classifier',
  verification: 'Verification',
}
const eventLabel = (kind: string) => EVENT_LABELS[kind] ?? kind

const eventTitle = (event: Pick<AnalyticsEvent, 'event' | 'tool' | 'purpose'>) => {
  if (event.tool) return event.tool
  if (event.purpose) {
    const clean = event.purpose.replace(/[_-]+/g, ' ')
    const labeled = clean.charAt(0).toUpperCase() + clean.slice(1)
    if (event.event === 'model.request') return `${labeled} request`
    if (event.event === 'embedding.request') return `${labeled} embedding`
    return labeled
  }
  return eventLabel(event.event)
}

const FIELD_LABELS: Record<string, string> = {
  id: 'ID',
  ok: 'Status',
  ms: 'Duration',
  ttftMs: 'First token',
  inputTokens: 'Input tokens',
  outputTokens: 'Output tokens',
  cachedInputTokens: 'Cached input',
  cacheWriteTokens: 'Cache write',
  reasoningTokens: 'Reasoning tokens',
  callId: 'Tool call ID',
  finish: 'Finish reason',
  provider: 'Provider',
  model: 'Model',
  surface: 'Surface',
  session: 'Session',
  turn: 'Turn',
  purpose: 'Purpose',
  tool: 'Tool',
  error: 'Error',
  startedAt: 'Started',
}

const pretty = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value, null, 2)
const fieldValue = (key: string, value: unknown) =>
  key === 'ok' ? (value ? 'Succeeded' : 'Failed')
  : (key === 'ms' || key === 'ttftMs') && typeof value === 'number' ? duration(value)
  : typeof value === 'number' && key.toLowerCase().includes('token') ? number(value)
  : pretty(value)

function eventStart(event: Pick<AnalyticsEvent, 'at' | 'startedAt' | 'ms'>): number {
  if (event.startedAt) {
    const parsed = Date.parse(event.startedAt)
    if (Number.isFinite(parsed)) return parsed
  }
  const end = Date.parse(event.at)
  return Number.isFinite(end) ? end - Math.max(0, event.ms) : 0
}

function turnSteps(turn: SessionTraceTurn): AnalyticsEvent[] {
  const nonTurn = turn.events.filter((item) => item.event !== 'turn')
  return nonTurn.length > 0 ? nonTurn : turn.events
}

function formatTime(iso: string): string {
  const parsed = Date.parse(iso)
  return Number.isFinite(parsed) ? formatWhen(parsed) : iso
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isStreamOutput(value: unknown): value is Array<Record<string, unknown>> {
  return Array.isArray(value) && value.length > 0 && value.every((item) => isRecord(item) && typeof item.type === 'string')
}

function isEmbeddingVectors(value: unknown): value is number[][] {
  return Array.isArray(value) && value.length > 0 && Array.isArray(value[0]) && typeof value[0][0] === 'number'
}

function MessagePartView({ part }: { part: unknown }) {
  if (!isRecord(part)) return <pre>{pretty(part)}</pre>
  const kind = part.type
  if (kind === 'text' && typeof part.text === 'string') {
    return <p className="an-msg-text">{part.text}</p>
  }
  if (kind === 'reasoning' && typeof part.text === 'string') {
    return (
      <details className="settings-disclosure an-msg-disclosure">
        <summary className="settings-disclosure-summary">
          <span className="settings-disclosure-label">Reasoning</span>
          <span className="an-payload-meta">{number(part.text.length)} chars</span>
        </summary>
        <div className="settings-disclosure-body"><p className="an-msg-text muted">{part.text}</p></div>
      </details>
    )
  }
  if (kind === 'tool-call') {
    return (
      <div className="an-msg-tool">
        <span className="an-msg-tool-name">{String(part.name ?? 'tool')}</span>
        {part.args !== undefined && <pre>{pretty(part.args)}</pre>}
      </div>
    )
  }
  if (kind === 'tool-result') {
    const content = typeof part.content === 'string' ? part.content : pretty(part.content)
    return (
      <div className="an-msg-tool">
        <span className="an-msg-tool-name">{part.isError ? 'Tool error' : 'Tool result'}{typeof part.name === 'string' ? ` · ${part.name}` : ''}</span>
        <pre>{content}</pre>
      </div>
    )
  }
  if (kind === 'image' || kind === 'document' || kind === 'audio') {
    return <span className="an-msg-attachment">{String(kind)}{typeof part.path === 'string' ? `: ${part.path}` : ''}</span>
  }
  return <pre>{pretty(part)}</pre>
}

function StructuredPayload({ value }: { value: unknown }) {
  if (isRecord(value) && (Array.isArray(value.messages) || typeof value.system === 'string')) {
    const system = typeof value.system === 'string' ? value.system : ''
    const messages = Array.isArray(value.messages) ? value.messages : []
    const tools = Array.isArray(value.tools) ? value.tools : []
    const toolNames = tools.map((t) => (isRecord(t) && typeof t.name === 'string' ? t.name : null)).filter(Boolean)
    return (
      <div className="an-structured">
        {system && (
          <details className="settings-disclosure an-msg-disclosure">
            <summary className="settings-disclosure-summary">
              <span className="settings-disclosure-label">System</span>
              <span className="an-payload-meta">{number(system.length)} chars</span>
            </summary>
            <div className="settings-disclosure-body"><p className="an-msg-text">{system}</p></div>
          </details>
        )}
        {messages.map((msg, idx) => {
          const role = isRecord(msg) && typeof msg.role === 'string' ? msg.role : 'message'
          const roleLabel = role.charAt(0).toUpperCase() + role.slice(1)
          const content = isRecord(msg) ? msg.content : msg
          const msgKey = `${role}-${idx}-${Array.isArray(content) ? content.length : String(content).slice(0, 16)}`
          let partSeq = 0
          return (
            <div key={msgKey} className="an-msg-card">
              <span className="an-msg-role">{roleLabel}</span>
              {Array.isArray(content)
                ? content.map((part) => {
                    const partKey = `${msgKey}-${isRecord(part) ? String(part.type ?? 'part') : 'raw'}-${partSeq++}`
                    return <MessagePartView key={partKey} part={part} />
                  })
                : <p className="an-msg-text">{pretty(content)}</p>}
            </div>
          )
        })}
        {tools.length > 0 && (
          <details className="settings-disclosure an-msg-disclosure">
            <summary className="settings-disclosure-summary">
              <span className="settings-disclosure-label">Tools</span>
              <span className="an-payload-meta">{number(tools.length)}</span>
            </summary>
            <div className="settings-disclosure-body">
              <p className="an-msg-text muted">{toolNames.length > 0 ? toolNames.join(', ') : pretty(tools)}</p>
            </div>
          </details>
        )}
      </div>
    )
  }
  if (isStreamOutput(value)) {
    const reasoning = value.filter((e) => e.type === 'reasoning' && typeof e.delta === 'string').map((e) => String(e.delta)).join('')
    const text = value.filter((e) => e.type === 'text' && typeof e.delta === 'string').map((e) => String(e.delta)).join('')
    const calls = value.filter((e) => e.type === 'tool-call')
    const done = value.find((e) => e.type === 'done')
    return (
      <div className="an-structured">
        {reasoning && (
          <details className="settings-disclosure an-msg-disclosure">
            <summary className="settings-disclosure-summary">
              <span className="settings-disclosure-label">Reasoning</span>
              <span className="an-payload-meta">{number(reasoning.length)} chars</span>
            </summary>
            <div className="settings-disclosure-body"><p className="an-msg-text muted">{reasoning}</p></div>
          </details>
        )}
        {text && (
          <div className="an-msg-card">
            <span className="an-msg-role">Assistant</span>
            <p className="an-msg-text">{text}</p>
          </div>
        )}
        {calls.map((call, idx) => (
          <div key={typeof call.id === 'string' ? call.id : `${String(call.name ?? 'tool')}-${idx}`} className="an-msg-card">
            <span className="an-msg-role">Tool call · {String(call.name ?? 'tool')}</span>
            {call.args !== undefined && <pre>{pretty(call.args)}</pre>}
          </div>
        ))}
        {done && typeof done.finishReason === 'string' && (
          <p className="an-payload-note">Finish: {done.finishReason}</p>
        )}
      </div>
    )
  }
  if (isEmbeddingVectors(value)) {
    return (
      <div className="an-msg-card">
        <p className="an-msg-text muted">{number(value.length)} {value.length === 1 ? 'vector' : 'vectors'} · {number(value[0]!.length)} dimensions</p>
      </div>
    )
  }
  return <pre>{pretty(value)}</pre>
}

function PayloadBlock({ label, value }: { label: string; value: unknown }) {
  const [raw, setRaw] = useState(false)
  const text = pretty(value)
  const { state: copyState, copy } = useCopy(text)
  const structured = isRecord(value) && (Array.isArray(value.messages) || typeof value.system === 'string')
    || isStreamOutput(value)
    || isEmbeddingVectors(value)
  return (
    <div className="an-payload">
      <div className="an-payload-head">
        <h4>{label}</h4>
        <div className="an-payload-actions">
          {structured && (
            <button type="button" className="an-copy-btn" aria-pressed={raw} onClick={() => setRaw(!raw)}>
              <span>{raw ? 'Formatted' : 'JSON'}</span>
            </button>
          )}
          <button
            type="button"
            className="an-copy-btn"
            onClick={copy}
          >
            <Icon name={copyState === 'copied' ? 'check' : 'copy'} size={13} />
            <span>{copyState === 'copied' ? 'Copied' : copyState === 'failed' ? 'Failed' : 'Copy'}</span>
          </button>
        </div>
      </div>
      {raw || !structured ? <pre>{text}</pre> : <StructuredPayload value={value} />}
    </div>
  )
}

function Dot({ ok }: { ok: boolean }) {
  return <span className={`an-dot${ok ? '' : ' fail'}`} role="img" aria-label={ok ? 'Succeeded' : 'Failed'} />
}

function Stat({ label, value, sub, hint, danger = false }: { label: string; value: string; sub?: string | null; hint?: string; danger?: boolean }) {
  return (
    <div className="an-stat" title={hint}>
      <span className="an-stat-label">{label}</span>
      <strong className={`an-stat-value${danger ? ' danger' : ''}`}>{value}</strong>
      {sub && <span className="an-stat-sub">{sub}</span>}
    </div>
  )
}

type Summary = Pick<AnalyticsReport, 'requests' | 'requestsWithUsage' | 'inputTokens' | 'outputTokens' | 'averageMs' | 'failures' | 'models'>

const MODEL_COLORS = [
  'var(--accent)',
  'var(--success)',
  'color-mix(in oklab, var(--accent) 50%, var(--surface))',
  'color-mix(in oklab, var(--success) 50%, var(--surface))',
  'color-mix(in oklab, var(--fg) 40%, var(--surface))',
]
const modelColor = (index: number) => MODEL_COLORS[index % MODEL_COLORS.length]!

const bucketLabel = (iso: string, unit: AnalyticsSeries['unit']) =>
  unit === 'hour'
    ? new Date(iso).toLocaleTimeString([], { hour: 'numeric' })
    : new Date(iso).toLocaleDateString([], { month: 'short', day: 'numeric' })

function Activity({ series, summary, label }: { series: AnalyticsSeries | null; summary: Summary; label: string }) {
  const [metric, setMetric] = useState<'requests' | 'tokens'>('requests')
  const [hovered, setHovered] = useState<number | null>(null)
  const buckets = series?.buckets ?? []
  const total = (bucket: AnalyticsSeries['buckets'][number]) => metric === 'requests' ? bucket.requests : bucket.inputTokens + bucket.outputTokens
  const peak = Math.max(1, ...buckets.map(total))
  const tracked = summary.requestsWithUsage < summary.requests ? `Only ${number(summary.requestsWithUsage)} of ${number(summary.requests)} requests reported token usage` : undefined
  const shown = hovered === null ? null : buckets[hovered]
  const format = (value: number) => metric === 'requests' ? number(value) : formatTokens(value)
  return (
    <section className="an-hero" aria-label="Activity">
      <div className="an-hero-top">
        <div className="an-hero-figure" title={tracked}>
          <span className="an-hero-label">{metric === 'requests' ? label : 'Tokens'}</span>
          <strong className="an-hero-value">{metric === 'requests' ? number(summary.requests) : formatTokens(summary.inputTokens + summary.outputTokens)}</strong>
          <span className="an-hero-sub">
            {metric === 'requests'
              ? `${summary.failures > 0 ? `${number(summary.failures)} failed` : 'None failed'}`
              : `${formatTokens(summary.inputTokens)} in · ${formatTokens(summary.outputTokens)} out`}
          </span>
        </div>
        <fieldset className="settings-segmented" aria-label="Chart metric">
          {(['requests', 'tokens'] as const).map((item) => (
            <button key={item} type="button" aria-pressed={metric === item} className={`settings-segmented-item${metric === item ? ' active' : ''}`} onClick={() => setMetric(item)}>
              {item === 'requests' ? 'Requests' : 'Tokens'}
            </button>
          ))}
        </fieldset>
      </div>

      <figure className="an-chart" aria-label={`${metric} over time`} onMouseLeave={() => setHovered(null)}>
        <span className="an-chart-max" aria-hidden="true">{format(peak)}</span>
        <div className="an-bars">
          {buckets.map((bucket, index) => {
            const upper = metric === 'requests' ? bucket.failures : bucket.outputTokens
            const lower = total(bucket) - upper
            return (
              <button
                type="button"
                key={bucket.at}
                className={`an-bar${hovered === index ? ' hover' : ''}`}
                aria-label={`${bucketLabel(bucket.at, series!.unit)}: ${format(total(bucket))}${metric === 'requests' && bucket.failures > 0 ? `, ${number(bucket.failures)} failed` : ''}`}
                onMouseEnter={() => setHovered(index)}
                onFocus={() => setHovered(index)}
                onBlur={() => setHovered((current) => (current === index ? null : current))}
              >
                <div className="an-bar-stack" style={{ height: `${(total(bucket) / peak) * 100}%` }}>
                  {upper > 0 && <span className={metric === 'requests' ? 'an-bar-fail' : 'an-bar-out'} style={{ flexGrow: upper }} />}
                  {lower > 0 && <span className="an-bar-main" style={{ flexGrow: lower }} />}
                </div>
              </button>
            )
          })}
          {shown && hovered !== null && (
            <div className="an-tip" style={{ left: `${((hovered + 0.5) / buckets.length) * 100}%` }} data-edge={hovered < 2 ? 'start' : hovered > buckets.length - 3 ? 'end' : undefined}>
              <strong>{bucketLabel(shown.at, series!.unit)}</strong>
              {metric === 'requests' ? (
                <>
                  <span>{number(shown.requests)} {shown.requests === 1 ? 'request' : 'requests'}</span>
                  {shown.failures > 0 && <span className="danger">{number(shown.failures)} failed</span>}
                </>
              ) : (
                <>
                  <span>{formatTokens(shown.inputTokens)} in</span>
                  <span>{formatTokens(shown.outputTokens)} out</span>
                </>
              )}
            </div>
          )}
        </div>
        {series && buckets.length > 0 && (
          <div className="an-axis" aria-hidden="true">
            <span>{bucketLabel(buckets[0]!.at, series.unit)}</span>
            <span>{bucketLabel(buckets[buckets.length - 1]!.at, series.unit)}</span>
          </div>
        )}
        {!series && <p className="an-chart-note">Reading the execution log…</p>}
      </figure>
    </section>
  )
}

function Spread({ models, selectedModel, onPick }: { models: AnalyticsReport['models']; selectedModel: string; onPick: (model: string) => void }) {
  const total = models.reduce((sum, item) => sum + item.requests, 0)
  return (
    <section className="an-panel" aria-label="Models">
      <h2 className="an-panel-title">Models</h2>
      {models.length === 0 ? <p className="an-panel-note">No model requests in this period.</p> : (
        <>
          <div className="an-share" aria-hidden="true">
            {models.map((item, index) => <span key={item.model} style={{ flexGrow: item.requests, background: modelColor(index) }} />)}
          </div>
          <div className="an-legend">
            {models.map((item, index) => {
              const active = selectedModel === item.model
              return (
                <button
                  type="button"
                  key={item.model}
                  className={`an-legend-row${active ? ' active' : ''}`}
                  aria-pressed={active}
                  title={`${item.model} · ${number(item.inputTokens)} in / ${number(item.outputTokens)} out`}
                  onClick={() => onPick(active ? '' : item.model)}
                >
                  <span className="an-legend-swatch" style={{ background: modelColor(index) }} />
                  <span className="an-legend-name">{shortModel(item.model)}</span>
                  {item.failures > 0 && <span className="an-legend-fail">{number(item.failures)} failed</span>}
                  <span className="an-legend-share">{Math.round((item.requests / total) * 100)}%</span>
                </button>
              )
            })}
          </div>
        </>
      )}
    </section>
  )
}

function Speed({ series, average, requests, failures }: { series: AnalyticsSeries | null; average: number | null; requests: number; failures: number }) {
  const latency = series?.latency
  const ready = latency && latency.p50 !== null && latency.p90 !== null && latency.p99 !== null
  const top = ready ? Math.max(1, latency.p99!) : 1
  const allFailed = requests > 0 && failures >= requests
  return (
    <section className="an-panel" aria-label="Speed">
      <h2 className="an-panel-title">Response time</h2>
      {!ready ? <p className="an-panel-note">{series ? 'No model requests in this period.' : 'Reading the execution log…'}</p> : (
        <>
          <div className="an-speed">
            {([['Typical (p50)', latency.p50!], ['Slow (p90)', latency.p90!], ['Slowest (p99)', latency.p99!]] as const).map(([name, value]) => (
              <div key={name}>
                <span>{name}</span>
                <strong>{duration(value)}</strong>
              </div>
            ))}
          </div>
          <div className={`an-rail${allFailed ? ' is-failed' : ''}`} aria-hidden="true">
            <span style={{ flexGrow: Math.max(0.15, latency.p50! / top) }} />
            <span style={{ flexGrow: Math.max(0, (latency.p90! - latency.p50!) / top) }} />
            <span style={{ flexGrow: Math.max(0, (latency.p99! - latency.p90!) / top) }} />
          </div>
          <p className="an-panel-note">
            {allFailed
              ? `Measured across ${number(latency.count)} failed ${latency.count === 1 ? 'request' : 'requests'}${average === null ? '' : `, ${duration(average)} on average`}.`
              : `Median, 90th and 99th percentile of ${number(latency.count)} ${latency.count === 1 ? 'request' : 'requests'}${average === null ? '' : `, ${duration(average)} on average`}.`}
          </p>
        </>
      )}
    </section>
  )
}

function EventDetail({ id, onOpenSession }: { id: string; onOpenSession?: (sessionId: string) => void }) {
  const [event, setEvent] = useState<Record<string, unknown> | null>(null)
  const [error, setError] = useState('')
  const [attachmentsOpen, setAttachmentsOpen] = useState(false)

  useEffect(() => {
    let active = true
    setEvent(null)
    setError('')
    api<Detail>('analytics-detail', { id }).then((value) => { if (active) setEvent(value.event) })
      .catch((reason: unknown) => { if (active) setError(message(reason)) })
    return () => { active = false }
  }, [id])

  if (error) return <p className="an-error" role="alert">{error}</p>
  if (!event) return <p className="an-detail-note">Loading…</p>

  const hidden = new Set(['input', 'output', 'attachments', 'at', 'event', 'ms', 'ttftMs', 'inputTokens', 'outputTokens', 'ok', 'id'])
  const meta = Object.entries(event).filter(([key, value]) => !hidden.has(key) && value !== undefined && value !== null && value !== '')
  const facts: Array<[string, string]> = [
    ['Status', event.ok ? 'Succeeded' : 'Failed'],
    ...(typeof event.ms === 'number' ? [['Duration', duration(event.ms)] as [string, string]] : []),
    ...(typeof event.ttftMs === 'number' ? [['First token', duration(event.ttftMs)] as [string, string]] : []),
    ...(typeof event.inputTokens === 'number' || typeof event.outputTokens === 'number'
      ? [['Tokens', `${number(Number(event.inputTokens ?? 0))} in · ${number(Number(event.outputTokens ?? 0))} out`] as [string, string]]
      : []),
    ['When', new Date(String(event.at)).toLocaleString()],
  ]
  return (
    <div className="an-detail">
      <dl className="an-facts">
        {facts.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd className={label === 'Status' && !event.ok ? 'danger' : ''}>{value}</dd>
          </div>
        ))}
      </dl>
      {typeof event.error === 'string' && event.error && <p className="an-error" role="alert">{event.error}</p>}
      {meta.filter(([key]) => key !== 'error').length > 0 && (
        <dl className="an-meta">
          {meta.filter(([key]) => key !== 'error').map(([key, value]) => (
            <div key={key}>
              <dt>{FIELD_LABELS[key] ?? key}</dt>
              <dd>{fieldValue(key, value)}</dd>
            </div>
          ))}
        </dl>
      )}
      {event.input !== undefined && <PayloadBlock label="Input" value={event.input} />}
      {event.output !== undefined && <PayloadBlock label="Output" value={event.output} />}
      {event.attachments !== undefined && (
        <details className="settings-disclosure an-attachments" onToggle={(e) => setAttachmentsOpen(e.currentTarget.open)}>
          <summary className="settings-disclosure-summary"><span className="settings-disclosure-label">Attachments</span></summary>
          {attachmentsOpen && <div className="settings-disclosure-body"><PayloadBlock label="Attachment data" value={event.attachments} /></div>}
        </details>
      )}
      {typeof event.session === 'string' && onOpenSession && (
        <button type="button" className="an-btn an-detail-action" onClick={() => onOpenSession(String(event.session))}>Open Session timeline</button>
      )}
    </div>
  )
}

function Step({ item, turn, index, nested, offsetMs, span }: {
  item: AnalyticsEvent
  turn: SessionTraceTurn
  index: number
  nested: boolean
  offsetMs: number
  span: number
}) {
  const [open, setOpen] = useState(false)
  const left = Math.max(0, Math.min(96, (offsetMs / span) * 100))
  const width = Math.max(2, Math.min(100 - left, (Math.max(0, item.ms) / span) * 100))
  const meta = [
    item.model && item.model !== turn.model ? shortModel(item.model) : null,
    item.inputTokens !== undefined && item.outputTokens !== undefined ? `${formatTokens(item.inputTokens)} in · ${formatTokens(item.outputTokens)} out` : null,
    typeof item.ttftMs === 'number' ? `first token ${duration(item.ttftMs)}` : null,
  ].filter(Boolean).join(' · ')
  return (
    <li className={`an-step${nested ? ' nested' : ''}${open ? ' open' : ''}`}>
      <button type="button" className="an-step-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="an-step-idx">{index}</span>
        {!item.ok && <Dot ok={false} />}
        <span className="an-step-name">{eventTitle(item)}</span>
        <span className="an-step-track" aria-hidden="true">
          <span className={item.ok ? '' : 'fail'} style={{ left: `${left}%`, width: `${width}%` }} />
        </span>
        <span className="an-step-ms">{duration(item.ms)}</span>
      </button>
      {meta && <p className="an-step-meta">{meta}</p>}
      {open && <EventDetail id={item.id} />}
    </li>
  )
}

function TurnStrip({ steps }: { steps: AnalyticsEvent[] }) {
  const parts = steps.filter((item) => item.ms > 0)
  if (parts.length === 0) return null
  return (
    <span className="an-strip" aria-hidden="true">
      {parts.map((item) => <span key={item.id} className={item.event === 'model.request' ? 'model' : item.event === 'tool.call' ? 'tool' : ''} style={{ flexGrow: item.ms }} />)}
    </span>
  )
}

function TurnCard({ turn, showSession = false, onOpenSession }: {
  turn: SessionTraceTurn
  showSession?: boolean
  onOpenSession?: (sessionId: string) => void
}) {
  const [open, setOpen] = useState(false)
  const origin = Date.parse(turn.startedAt)
  const span = Math.max(1, turn.spanMs || turn.ms || 1)
  const steps = turnSteps(turn)
  const toolCalls = new Set(steps.filter((item) => item.event === 'tool.call' && item.callId).map((item) => item.callId!))
  const sub = [
    formatTime(turn.startedAt),
    showSession && turn.model ? shortModel(turn.model) : null,
    showSession && turn.surface ? turn.surface : null,
    turn.inputTokens || turn.outputTokens ? `${formatTokens(turn.inputTokens + turn.outputTokens)} tokens` : null,
    `${steps.length} ${steps.length === 1 ? 'step' : 'steps'}`,
  ].filter(Boolean).join(' · ')
  return (
    <li className={`an-card${open ? ' open' : ''}`}>
      <button type="button" className="an-card-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="an-card-chevron"><Icon name="chevron" size={14} /></span>
        <span className="an-card-text">
          <span className="an-card-title">
            {!turn.ok && <Dot ok={false} />}
            Turn {turn.index}
            {!turn.ok && <span className="an-fail-note">Failed</span>}
            {turn.ok && turn.failures > 0 && <span className="an-warn-note">{turn.failures} {turn.failures === 1 ? 'issue' : 'issues'}</span>}
          </span>
          <span className="an-card-sub" title={new Date(turn.startedAt).toLocaleString()}>{sub}</span>
        </span>
        <TurnStrip steps={steps} />
        <span className="an-card-ms">{duration(turn.ms)}</span>
      </button>
      {open && (
        <div className="an-card-body">
          {showSession && turn.session && onOpenSession && (
            <button type="button" className="an-btn an-card-action" onClick={() => onOpenSession(turn.session!)}>Open Session timeline</button>
          )}
          <ol className="an-steps">
            {steps.map((item, idx) => (
              <Step
                key={item.id}
                item={item}
                turn={turn}
                index={idx + 1}
                span={span}
                offsetMs={Math.max(0, eventStart(item) - origin)}
                nested={(item.parentCallId ? toolCalls.has(item.parentCallId) : false) || (item.event !== 'tool.call' && Boolean(item.callId && toolCalls.has(item.callId)))}
              />
            ))}
          </ol>
        </div>
      )}
    </li>
  )
}

function EventCard({ item, onOpenSession }: { item: AnalyticsEvent; onOpenSession?: (sessionId: string) => void }) {
  const [open, setOpen] = useState(false)
  const sub = [
    eventLabel(item.event),
    item.model ? shortModel(item.model) : null,
    item.surface,
    formatTime(item.at),
    item.inputTokens !== undefined && item.outputTokens !== undefined ? `${formatTokens(item.inputTokens)} in · ${formatTokens(item.outputTokens)} out` : null,
  ].filter(Boolean).join(' · ')
  return (
    <li className={`an-card${open ? ' open' : ''}`}>
      <button type="button" className="an-card-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="an-card-chevron"><Icon name="chevron" size={14} /></span>
        <span className="an-card-text">
          <span className="an-card-title">
            {!item.ok && <Dot ok={false} />}
            {eventTitle(item)}
            {!item.ok && <span className="an-fail-note">Failed</span>}
          </span>
          <span className="an-card-sub" title={new Date(item.at).toLocaleString()}>{sub}</span>
        </span>
        <span className="an-card-ms">{duration(item.ms)}</span>
      </button>
      {open && <div className="an-card-body"><EventDetail id={item.id} onOpenSession={onOpenSession} /></div>}
    </li>
  )
}

function Pager({ offset, total, pageSize = 30, noun, onPage }: {
  offset: number
  total: number
  pageSize?: number
  noun: string
  onPage: (next: number) => void
}) {
  if (total === 0) return null
  const to = Math.min(total, offset + pageSize)
  return (
    <div className="an-pager">
      <span>{total <= pageSize ? `${number(total)} ${noun}` : `${number(offset + 1)}–${number(to)} of ${number(total)} ${noun}`}</span>
      {total > pageSize && (
        <div className="an-pager-actions">
          <button className="an-btn" type="button" disabled={offset === 0} onClick={() => onPage(Math.max(0, offset - pageSize))}>Previous</button>
          <button className="an-btn" type="button" disabled={offset + pageSize >= total} onClick={() => onPage(offset + pageSize)}>Next</button>
        </div>
      )}
    </div>
  )
}

const PERIODS = [
  { value: '1', label: '24 hours' },
  { value: '7', label: '7 days' },
  { value: '30', label: '30 days' },
  { value: '0', label: 'All time' },
]

export function Analytics({
  session = null,
  onSessionChange,
}: {
  session?: AnalyticsSessionTarget | null
  onSessionChange?: (next: AnalyticsSessionTarget | null) => void
} = {}) {
  const [view, setView] = useState<'turns' | 'events'>('turns')
  const [events, setEvents] = useState<AnalyticsReport | null>(null)
  const [turns, setTurns] = useState<AnalyticsTurnsReport | null>(null)
  const [series, setSeries] = useState<AnalyticsSeries | null>(null)
  const [sessionReport, setSessionReport] = useState<SessionTraceReport | null>(null)
  const [query, setQuery] = useState('')
  const [modelFilter, setModelFilter] = useState('')
  const [failedOnly, setFailedOnly] = useState(false)
  const debouncedQuery = useDebouncedValue(query.trim(), 260)
  const effectiveQuery = modelFilter || debouncedQuery
  const [kind, setKind] = useState('all')
  const [days, setDays] = useState('7')
  const [offset, setOffset] = useState(0)
  const [refresh, setRefresh] = useState(0)
  const [error, setError] = useState('')
  const [loadingList, setLoadingList] = useState(false)
  const [oldestFirst, setOldestFirst] = useState(false)

  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh explicitly reloads the report
  useEffect(() => {
    let active = true
    const fail = (reason: unknown) => { if (active) { setError(message(reason)); setLoadingList(false) } }
    setLoadingList(true)
    if (session) {
      setSessionReport(null)
      api<SessionTraceReport>('session-traces', { session: session.id })
        .then((value) => { if (active) { setSessionReport(value); setError(''); setLoadingList(false) } }).catch(fail)
    } else if (view === 'turns') {
      api<AnalyticsTurnsReport>('analytics-turns', { query: effectiveQuery, event: kind, days: Number(days), offset })
        .then((value) => { if (active) { setTurns(value); setError(''); setLoadingList(false) } }).catch(fail)
    } else {
      api<AnalyticsReport>('analytics', { query: effectiveQuery, event: kind, days: Number(days), offset })
        .then((value) => { if (active) { setEvents(value); setError(''); setLoadingList(false) } }).catch(fail)
    }
    return () => { active = false }
  }, [session?.id, view, effectiveQuery, kind, days, offset, refresh])

  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh explicitly reloads the series
  useEffect(() => {
    if (session) return
    let active = true
    api<AnalyticsSeries>('analytics-series', { query: effectiveQuery, days: Number(days) })
      .then((value) => { if (active) setSeries(value) }).catch((reason: unknown) => { if (active) setError(message(reason)) })
    return () => { active = false }
  }, [session, effectiveQuery, days, refresh])

  const change = (action: () => void) => { setOffset(0); action() }
  const openSession = (id: string) => onSessionChange?.({ id, label: id })
  const summary: Summary | null = view === 'turns' ? turns : events
  const sessionTurns = sessionReport ? (oldestFirst ? [...sessionReport.turns].reverse() : sessionReport.turns) : []
  const visibleTurns = turns ? (failedOnly ? turns.turns.filter((turn) => !turn.ok) : turns.turns) : []
  const visibleEvents = events ? (failedOnly ? events.events.filter((item) => !item.ok) : events.events) : []

  return (
    <div className="settings-workspace">
      <div className="settings-inner analytics">
        <PageHeader
          back={session && onSessionChange ? (
            <button type="button" className="settings-back" onClick={() => onSessionChange(null)}>
              <Icon name="arrow-left" size={15} />
              <span>All analytics</span>
            </button>
          ) : undefined}
          title={session ? session.label : 'Analytics'}
          description={session ? 'Everything this Session did, turn by turn.' : 'Requests, tokens, speed, and failures across Milo.'}
          action={
            <div className="an-head-actions">
              {session && <button className="an-btn" type="button" onClick={() => setOldestFirst(!oldestFirst)}>{oldestFirst ? 'Oldest first' : 'Newest first'}</button>}
              <button className={`an-btn an-btn-icon${loadingList ? ' is-spinning' : ''}`} type="button" title="Refresh" aria-label="Refresh analytics" onClick={() => setRefresh((n) => n + 1)}>
                <Icon name="refresh" size={15} />
              </button>
            </div>
          }
        />

        {error && (
          <div className="an-error" role="alert">
            <span>{error}</span>
            <button className="an-btn" type="button" onClick={() => { setError(''); setRefresh((n) => n + 1) }}>Retry</button>
          </div>
        )}

        {session ? (
          <>
            {sessionReport && (
              <section className="an-stats" aria-label="Overview">
                <Stat label="Turns" value={number(sessionReport.turnsCount)} sub={`${number(sessionReport.requests)} requests · ${number(sessionReport.toolCalls)} tool calls`} />
                <Stat label="Tokens" value={formatTokens(sessionReport.inputTokens + sessionReport.outputTokens)} sub={`${formatTokens(sessionReport.inputTokens)} in · ${formatTokens(sessionReport.outputTokens)} out`} />
                <Stat label="Time" value={duration(sessionReport.totalMs)} />
                <Stat label="Failed" value={number(sessionReport.failures)} danger={sessionReport.failures > 0} />
              </section>
            )}
            {!sessionReport && !error && <div className="an-empty"><WaitLine label="Loading this Session…" /></div>}
            {sessionReport?.turns.length === 0 && <p className="an-empty">Nothing was recorded for this Session yet.</p>}
            <ul className="an-list">{sessionTurns.map((turn) => <TurnCard key={turn.id} turn={turn} />)}</ul>
          </>
        ) : (
          <>
            <div className="an-controls">
              <fieldset className="settings-segmented" aria-label="Period">
                {PERIODS.map((period) => (
                  <button key={period.value} type="button" aria-pressed={days === period.value} className={`settings-segmented-item${days === period.value ? ' active' : ''}`} onClick={() => change(() => setDays(period.value))}>{period.label}</button>
                ))}
              </fieldset>
            </div>

            {summary && <Activity series={series} summary={summary} label="Model requests" />}
            {summary && (
              <div className="an-pair">
                <Spread models={summary.models} selectedModel={modelFilter} onPick={(model) => change(() => setModelFilter(model))} />
                <Speed series={series} average={summary.averageMs} requests={summary.requests} failures={summary.failures} />
              </div>
            )}

            <section className="an-section" aria-label="History">
              <div className="an-section-head">
                <div className="an-head-left">
                  <fieldset className="settings-segmented" aria-label="History view">
                    <button type="button" aria-pressed={view === 'turns'} className={`settings-segmented-item${view === 'turns' ? ' active' : ''}`} onClick={() => { setOffset(0); setView('turns') }}>Turns</button>
                    <button type="button" aria-pressed={view === 'events'} className={`settings-segmented-item${view === 'events' ? ' active' : ''}`} onClick={() => { setOffset(0); setView('events') }}>Events</button>
                  </fieldset>
                  <button
                    type="button"
                    className={`an-filter-chip${failedOnly ? ' active danger' : ''}`}
                    aria-pressed={failedOnly}
                    onClick={() => setFailedOnly((f) => !f)}
                  >
                    <Icon name="alert-circle" size={13} />
                    <span>Failed only</span>
                  </button>
                  {modelFilter && (
                    <button
                      type="button"
                      className="an-filter-chip active"
                      onClick={() => change(() => setModelFilter(''))}
                      title="Clear model filter"
                    >
                      <span>{shortModel(modelFilter)}</span>
                      <Icon name="x" size={12} />
                    </button>
                  )}
                </div>
                <div className="an-filters">
                  <div className="an-search">
                    <Icon name="search" size={15} />
                    <input aria-label="Search history" placeholder="Search model, session, or tool" value={query} onChange={(e) => change(() => { setModelFilter(''); setQuery(e.target.value) })} />
                    {query && (
                      <button type="button" className="an-search-clear" aria-label="Clear search" onClick={() => change(() => setQuery(''))}>
                        <Icon name="x" size={13} />
                      </button>
                    )}
                  </div>
                  {view === 'events' && <div className="an-select-wrap">
                    <Select
                      label="Event type"
                      value={kind}
                      choices={[
                        { value: 'all', label: 'All events' },
                        { value: 'model.request', label: 'Model requests' },
                        { value: 'tool.call', label: 'Tool calls' },
                        { value: 'turn', label: 'Turns' },
                        { value: 'classifier.request', label: 'Classifier' },
                        { value: 'embedding.request', label: 'Embeddings' },
                        { value: 'verification', label: 'Verification' },
                      ]}
                      onChange={(next) => change(() => setKind(next))}
                    />
                  </div>}
                </div>
              </div>

              {view === 'turns' ? (
                <>
                  {!turns && !error && <div className="an-empty"><WaitLine label="Reading the execution log…" /></div>}
                  {turns && visibleTurns.length === 0 && <p className="an-empty">{failedOnly ? 'No failed turns on this page.' : 'No turns match these filters.'}</p>}
                  <ul className={`an-list${loadingList ? ' is-loading' : ''}`}>
                    {visibleTurns.map((turn) => (
                      <TurnCard key={`${turn.session ?? ''}:${turn.id}:${turn.startedAt}`} turn={turn} showSession onOpenSession={onSessionChange ? openSession : undefined} />
                    ))}
                  </ul>
                  {turns && <Pager offset={offset} total={turns.total} noun={turns.total === 1 ? 'turn' : 'turns'} onPage={setOffset} />}
                </>
              ) : (
                <>
                  {!events && !error && <div className="an-empty"><WaitLine label="Reading the execution log…" /></div>}
                  {events && visibleEvents.length === 0 && <p className="an-empty">{failedOnly ? 'No failed events on this page.' : 'No events match these filters.'}</p>}
                  <ul className={`an-list${loadingList ? ' is-loading' : ''}`}>
                    {visibleEvents.map((item) => <EventCard key={item.id} item={item} onOpenSession={onSessionChange ? openSession : undefined} />)}
                  </ul>
                  {events && <Pager offset={offset} total={events.total} noun={events.total === 1 ? 'event' : 'events'} onPage={setOffset} />}
                </>
              )}
            </section>
          </>
        )}
      </div>
    </div>
  )
}
