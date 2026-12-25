import { createPortal } from 'react-dom'
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { useCopy, type CopyState } from '../lib/clipboard.js'
import { thoughtLabel } from '../../../src/core/sessions/format.ts'
import { formatWhen } from '../../../src/core/time.js'
import { formatTokens, humanSize } from '../../../src/util/format.ts'
import type { BotAuthor, FrameAttachment, SessionCardItem, ThinkingDisplay, ToolMark, TranscriptPart, TurnSource } from '@protocol'
import { proseOf, waitIndicator } from '../../../src/gateways/web/protocol.ts'
import type { RoutineDelivery } from '../../../src/core/outgoing.ts'
import { toolBrand, toolParts, changeTotals, groupComputerRuns } from '../../../src/gateways/tool-line.ts'
import type { FileChange } from '../../../src/core/change.ts'
import { toolRows } from './tool-runs.js'
import type { TodoItem, TodoStatus } from '../../../src/core/todos.ts'
import { attachmentUrl, authHeaders, toolPreviewUrl } from '../lib/api.js'
import { Markdown } from './Markdown.js'
import { GenUi } from './genui/GenUi.js'
import { Icon, type IconName } from '../ui/Icons.js'
import { MiloMark } from '../ui/MiloMark.js'
import { toolIconName } from '../ui/tool-icons.js'
import { ImageViewer } from '../ui/ImageViewer.js'
import { WaitLine } from '../ui/WaitLine.js'
import { extractToolBot } from '../../../src/core/crew-avatars.js'
import { extractCreatedRoutine } from '../../../src/core/routine-card.js'
import { isAudio, isVideo } from '../../../src/core/media-kinds.js'
import { BotAvatar, botAvatarOf, botToneOf, type CrewAvatar } from '../crew/BotAvatar.js'
import type { Suggestion } from './suggestions.js'
import type { ChatMessage } from './message.js'
import { LocalImages } from './LocalImage.js'

function AttachmentMeta({ item }: { item: FrameAttachment }) {
  return (
    <div className="attachment-meta">
      <span className="attachment-name" title={item.name}>{item.name}</span>
      <small className="attachment-size">{humanSize(item.size)}</small>
      <a
        className="attachment-download"
        href={attachmentUrl(item.id)}
        download={item.name}
        title={`Download ${item.name}`}
        aria-label={`Download ${item.name}`}
      >
        <Icon name="download" size={14} />
      </a>
    </div>
  )
}

/**
 * The files delivered into this conversation. Pictures, videos, and audio show
 * an inline preview; anything else is a row to download.
 *
 * A picture opens over the app, not at its own address: a link would take the
 * person out of the conversation and into the browser's own picture, with no way
 * back to the thread but the browser's own history.
 */
function Attachments({ items }: { items: FrameAttachment[] }) {
  const [openIndex, setOpenIndex] = useState<number | null>(null)
  const close = useCallback((): void => setOpenIndex(null), [])
  const imageItems = items.filter((item) => item.image)
  const viewerItems = imageItems.map((item) => ({ src: attachmentUrl(item.id), name: item.name }))
  return <>
    <div className="attachments">{items.map((item) => {
      if (item.image) {
        const imageIdx = imageItems.indexOf(item)
        return <button className="attachment-image" key={item.id} type="button" title={`Open ${item.name}`} onClick={() => setOpenIndex(imageIdx)}><img src={attachmentUrl(item.id)} alt={item.name} loading="lazy" /></button>
      }
      if (isVideo(item.mimeType)) {
        return (
          <div className="attachment-video" key={item.id}>
            <video src={attachmentUrl(item.id)} controls preload="metadata" playsInline>
              <track kind="captions" />
            </video>
            <AttachmentMeta item={item} />
          </div>
        )
      }
      if (isAudio(item.mimeType)) {
        return (
          <div className="attachment-audio" key={item.id}>
            <audio src={attachmentUrl(item.id)} controls preload="metadata">
              <track kind="captions" />
            </audio>
            <AttachmentMeta item={item} />
          </div>
        )
      }
      return <a className="attachment-file" key={item.id} href={attachmentUrl(item.id)} download={item.name}><Icon name="file" size={16} /><span className="attachment-name">{item.name}</span><small className="attachment-size">{humanSize(item.size)}</small></a>
    })}</div>
    {openIndex !== null && <ImageViewer items={viewerItems} initialIndex={openIndex} onClose={close} />}
  </>
}

/**
 * Folds a tool call's detail area open and closed without leaving collapsed rows mounted.
 */
function ToolCollapse({ open, children }: { open: boolean; children: ReactNode }) {
  const [mounted, setMounted] = useState(open)
  const [shown, setShown] = useState(open)

  useEffect(() => {
    if (open) {
      setMounted(true)
      let inner = 0
      const outer = window.requestAnimationFrame(() => {
        inner = window.requestAnimationFrame(() => setShown(true))
      })
      return () => {
        window.cancelAnimationFrame(outer)
        window.cancelAnimationFrame(inner)
      }
    }
    setShown(false)
    if (!mounted) return
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      setMounted(false)
      return
    }
    const timer = window.setTimeout(() => setMounted(false), 280)
    return () => window.clearTimeout(timer)
  }, [open, mounted])

  if (!mounted) return null
  return (
    <div
      className={`tool-collapse${shown ? ' is-open' : ''}`}
      onTransitionEnd={(event) => {
        if (!open && event.target === event.currentTarget && event.propertyName === 'grid-template-rows') {
          setMounted(false)
        }
      }}
    >
      <div className="tool-collapse-clip">
        <div className="tool-collapse-body">{children}</div>
      </div>
    </div>
  )
}

/**
 * One call, as a line: the mark, the tool's name, and the one value worth showing.
 */
function ToolLine({ tool, sessionId, crewBots }: { tool: ToolMark; sessionId?: string; crewBots?: BotAuthor[] }) {
  const [open, setOpen] = useState(false)
  const { state: copied, copy } = useCopy(tool.text)
  const label = copyLabel(copied)
  const brand = toolBrand(tool.name)
  const { label: toolName, value } = toolParts(tool.name, tool.text)
  const sole = !toolName && value !== ''
  const totals = changeTotals(tool.change)
  const change = tool.change && tool.change.length > 0 ? tool.change : null
  const result = tool.result || null
  const preview = tool.preview ?? null
  const images = tool.images && tool.images.length > 0 ? tool.images : null
  const hasDetail = change !== null || result !== null || preview !== null || images !== null || !!tool.input
  const canOpen = hasDetail || tool.state === 'running'
  const bot = extractToolBot(tool, crewBots)
  const routine = bot ? null : extractCreatedRoutine(tool, { sessionId })
  const line = <code>
    {bot
      ? <BotAvatar avatar={bot.avatar} state={tool.state} size={26} className="tool-bot-avatar" />
      : <Icon className="tool-mark" name={brand ?? toolIconName(tool.name)} size={14} />}{' '}
    {bot ? (
      <>
        <span className="tool-name">{bot.name}</span>
        {(bot.task || value) && <span className="tool-value">{bot.task ?? value}</span>}
        {bot.model && <span className="tool-bot-model">{bot.model}</span>}
      </>
    ) : routine ? (
      <>
        <span className="tool-name">{routine.name}</span>
        {routine.summary && <span className="tool-value">{routine.summary}</span>}
      </>
    ) : (
      <>
        {toolName && <span className="tool-name">{toolName}</span>}
        {value && <span className={sole ? 'tool-name tool-command' : 'tool-value'}>{value}</span>}
      </>
    )}
    {(totals.additions > 0 || totals.deletions > 0) && <span className="tool-change-count">
      {totals.additions > 0 && <span className="plus">+{totals.additions}</span>}
      {totals.deletions > 0 && <span className="minus">−{totals.deletions}</span>}
    </span>}
    {tool.state === 'failed' && <span className="tool-failed">failed</span>}
  </code>

  if (routine) {
    return (
      <div className="tool-call">
        <div className={`tool-routine-card${tool.state ? ` ${tool.state}` : ''}`}>
          {canOpen ? (
            <button
              className="tool-routine-toggle"
              type="button"
              aria-expanded={open}
              aria-label={`${open ? 'Hide' : 'Show'} routine details`}
              title={open ? 'Hide routine details' : 'Show routine details'}
              onClick={() => setOpen((current) => !current)}
            >
              <span className="tool-routine-badge" aria-hidden="true">
                <Icon name="repeat" size={14} />
              </span>
              <span className="tool-routine-copy">
                <span className="tool-routine-head">
                  <span className="tool-routine-name">{routine.name}</span>
                  {tool.state === 'failed' && <span className="tool-failed">failed</span>}
                </span>
                {routine.summary && <span className="tool-routine-summary">{routine.summary}</span>}
              </span>
            </button>
          ) : (
            <div className="tool-routine-toggle">
              <span className="tool-routine-badge" aria-hidden="true">
                <Icon name="repeat" size={14} />
              </span>
              <span className="tool-routine-copy">
                <span className="tool-routine-head">
                  <span className="tool-routine-name">{routine.name}</span>
                  {tool.state === 'failed' && <span className="tool-failed">failed</span>}
                </span>
                {routine.summary && <span className="tool-routine-summary">{routine.summary}</span>}
              </span>
            </div>
          )}
        </div>
        <ToolCollapse open={open}>
          <div className="tool-result tool-bot-detail">
            {(routine.schedule || routine.nextRun || routine.destination || routine.allow || routine.silentNote || routine.limitNote || routine.routineId) && (
              <dl className="tool-routine-fields">
                {routine.schedule && <div className="tool-routine-field"><dt>Schedule</dt><dd>{routine.schedule}</dd></div>}
                {routine.nextRun && <div className="tool-routine-field"><dt>Next run</dt><dd>{routine.nextRun}</dd></div>}
                {routine.destination && <div className="tool-routine-field"><dt>Deliver to</dt><dd>{routine.destination}</dd></div>}
                {routine.allow && <div className="tool-routine-field"><dt>Allowed tools</dt><dd>{routine.allow}</dd></div>}
                {routine.silentNote && <div className="tool-routine-field"><dt>Mode</dt><dd>{routine.silentNote}</dd></div>}
                {routine.limitNote && <div className="tool-routine-field"><dt>Limit</dt><dd>{routine.limitNote}</dd></div>}
                {routine.routineId && <div className="tool-routine-field"><dt>ID</dt><dd className="tool-routine-id">{routine.routineId}</dd></div>}
              </dl>
            )}
            {routine.prompt && <pre className="tool-result-body">{routine.prompt}</pre>}
            {!routine.prompt && result && <pre className="tool-result-body">{result}</pre>}
            {!routine.prompt && !result && tool.input && <pre className="tool-result-body">{tool.input}</pre>}
          </div>
        </ToolCollapse>
      </div>
    )
  }

  return (
    <div className="tool-call">
      <div className={`tool-line${tool.state ? ` ${tool.state}` : ''}`}>
        {canOpen ? (
          <button
            className="tool-line-toggle"
            type="button"
            aria-expanded={open}
            aria-label={`${open ? 'Hide' : 'Show'} ${change ? 'the change' : 'the tool result'}`}
            title={open ? (change ? 'Hide the change' : 'Hide tool result') : (change ? 'Show the change' : 'Show tool result')}
            onClick={() => setOpen((current) => !current)}
          >{line}</button>
        ) : line}
        <button
          className={`tool-copy-btn${copied === 'failed' ? ' failed' : ''}`}
          type="button"
          title={label}
          aria-label={label}
          onClick={copy}
        >
          <Icon name={copied === 'copied' ? 'check' : 'copy'} size={14} />
          {copied === 'failed' && <span className="message-tool-label">Copy failed</span>}
        </button>
      </div>
      <ToolCollapse open={open}>
        {bot && (
          <div className="tool-result tool-bot-detail">
            <div className="tool-bot-detail-head">
              <BotAvatar avatar={bot.avatar} state={tool.state} size={46} />
              <div className="tool-bot-detail-meta">
                <strong>{bot.name}</strong>
                {bot.model && <span>{bot.model}</span>}
              </div>
            </div>
            {bot.mission && <pre className="tool-result-body">{bot.mission}</pre>}
            {bot.report && <pre className="tool-result-body">{bot.report}</pre>}
            {!bot.mission && !bot.report && tool.input && <pre className="tool-result-body">{tool.input}</pre>}
          </div>
        )}
        {!bot && tool.input && <ToolResult text={tool.input} />}
        {change && <ToolChange files={change} />}
        {!bot && !change && result && <ToolResult text={result} />}
        {!bot && preview && <ToolPreview id={preview.id} callId={tool.callId} sessionId={sessionId} width={preview.width} height={preview.height} />}
        {!bot && images && <ToolImages items={images} />}
        {!hasDetail && <div className="tool-result tool-running" role="status">{tool.state === 'running' ? 'Tool is still running.' : 'No output is available.'}</div>}
      </ToolCollapse>
    </div>
  )
}

/**
 * The lines a call changed, shown when its tool line opens. What a call wrote is the
 * thing the person came to check — the numbers on the line say how much, and this is
 * which lines. Green and red are the diff's own marking, the one place colour is data.
 */
function ToolChange({ files }: { files: FileChange[] }) {
  return (
    <div className="tool-result tool-change">
      <div className="tool-change-body">
        {files.map((file) => <div className="tool-change-file" key={file.path}>
          {files.length > 1 && <div className="tool-change-path" title={file.path}>
            {file.path}{file.created ? ' (new)' : file.deleted ? ' (deleted)' : ''}
          </div>}
          <div className="tool-change-lines">
            {file.lines.map((line) => <div
              className={`tool-change-line ${line.kind}`}
              key={`${line.kind}:${line.old ?? ''}:${line.new ?? ''}`}
            >
              <span className="tool-change-num">{line.old ?? ''}</span>
              <span className="tool-change-num">{line.new ?? ''}</span>
              <span className="tool-change-mark">{line.kind === 'add' ? '+' : line.kind === 'remove' ? '−' : ' '}</span>
              <span className="tool-change-text">{line.text === '' ? ' ' : line.text}</span>
            </div>)}
            {file.truncated && <div className="tool-change-more">…</div>}
          </div>
        </div>)}
      </div>
    </div>
  )
}

/**
 * What the call came back with, shown only when its tool line opens. The server caps it,
 * and the whole record also lives in Copy raw.
 */
function ToolResult({ text }: { text: string }) {
  return (
    <div className="tool-result">
      <pre className="tool-result-body">{text}</pre>
    </div>
  )
}

/**
 * Ephemeral desktop screenshot preview, fetched via authenticated `fetch()` only
 * while its tool row is expanded. Collapsed rows mount nothing and issue zero requests.
 */
function ToolPreview({ id, callId, sessionId, width, height }: { id: string; callId?: string; sessionId?: string; width: number; height: number }) {
  const [state, setState] = useState<
    { kind: 'loading' }
    | { kind: 'ready'; url: string }
    | { kind: 'expired' }
    | { kind: 'decode-error' }
    | { kind: 'error' }
  >({ kind: 'loading' })
  const [open, setOpen] = useState(false)
  const close = useCallback((): void => setOpen(false), [])

  useEffect(() => {
    setOpen(false)
    if (!callId || !sessionId) {
      setState({ kind: 'error' })
      return
    }
    const controller = new AbortController()
    let objectUrl: string | null = null
    setState({ kind: 'loading' })
    fetch(toolPreviewUrl(id, callId, sessionId), {
      headers: authHeaders(),
      cache: 'no-store',
      signal: controller.signal,
    })
      .then(async (response) => {
        if (response.status === 410 || response.status === 404) {
          setState({ kind: 'expired' })
          return
        }
        if (!response.ok) {
          setState({ kind: 'error' })
          return
        }
        const blob = await response.blob()
        if (controller.signal.aborted) return
        objectUrl = URL.createObjectURL(blob)
        setState({ kind: 'ready', url: objectUrl })
      })
      .catch(() => {
        if (!controller.signal.aborted) setState({ kind: 'error' })
      })
    return () => {
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [id, callId, sessionId])

  return (
    <div className="tool-result tool-preview">
      {state.kind === 'ready' ? (
        <>
          <button
            className="tool-preview-btn"
            type="button"
            title="Open desktop window preview"
            aria-label="Open desktop window preview"
            onClick={() => setOpen(true)}
          >
            <img
              className="tool-preview-img"
              src={state.url}
              width={width}
              height={height}
              alt="Desktop window preview"
              onError={() => {
                setOpen(false)
                setState({ kind: 'decode-error' })
              }}
            />
          </button>
          {open && <ImageViewer src={state.url} name="Desktop window preview" onClose={close} />}
        </>
      ) : state.kind === 'expired' ? (
        <div className="tool-preview-note" role="status">Preview expired.</div>
      ) : state.kind === 'decode-error' ? (
        <div className="tool-preview-note" role="status">Could not decode preview image.</div>
      ) : state.kind === 'error' ? (
        <div className="tool-preview-note" role="status">Preview unavailable.</div>
      ) : (
        <div className="tool-preview-note" role="status">Loading preview…</div>
      )}
    </div>
  )
}

/**
 * Persisted images returned by a tool call (such as `view_image`), loaded only
 * while its tool row is expanded and zoomable in `ImageViewer`.
 */
function ToolImages({ items }: { items: FrameAttachment[] }) {
  const [openIndex, setOpenIndex] = useState<number | null>(null)
  const [failed, setFailed] = useState<Record<string, boolean>>({})
  const close = useCallback((): void => setOpenIndex(null), [])
  const visible = items.filter((item) => !failed[item.id])
  const viewerItems = visible.map((item) => ({ src: attachmentUrl(item.id), name: item.name }))

  return (
    <div className="tool-result tool-preview tool-images">
      {items.map((item) => {
        const src = attachmentUrl(item.id)
        if (failed[item.id]) {
          return <div key={item.id} className="tool-preview-note" role="status">Image unavailable.</div>
        }
        const visibleIdx = visible.indexOf(item)
        return (
          <button
            key={item.id}
            className="tool-preview-btn"
            type="button"
            title={`Open ${item.name}`}
            aria-label={`Open ${item.name}`}
            onClick={() => setOpenIndex(visibleIdx)}
          >
            <img
              className="tool-preview-img"
              src={src}
              alt={item.name}
              loading="lazy"
              onError={() => setFailed((current) => ({ ...current, [item.id]: true }))}
            />
          </button>
        )
      })}
      {openIndex !== null && <ImageViewer items={viewerItems} initialIndex={openIndex} onClose={close} />}
    </div>
  )
}

/**
 * Calls made one after another are steps of one sequence, joined by a thread.
 */
function ToolRun({ steps, sessionId, crewBots }: { steps: Array<{ tool: ToolMark; key: string }>; sessionId?: string; crewBots?: BotAuthor[] }) {
  const segments = groupComputerRuns(steps, (step) => step.tool.name)
  return <div className="tool-run">
    {segments.map((segment) =>
      segment.kind === 'single' ? (
        <ToolLine key={segment.item.key} tool={segment.item.tool} sessionId={sessionId} crewBots={crewBots} />
      ) : (
        <ComputerToolGroup key={`cg-${segment.items[0]!.key}`} steps={segment.items} sessionId={sessionId} crewBots={crewBots} />
      ),
    )}
  </div>
}

/**
 * Collapses consecutive `computer_*` calls into one live summary line showing
 * the latest desktop action, expanding all steps on click.
 */
function ComputerToolGroup({
  steps,
  sessionId,
  crewBots,
}: {
  steps: Array<{ tool: ToolMark; key: string }>
  sessionId?: string
  crewBots?: BotAuthor[]
}) {
  const [open, setOpen] = useState(false)
  const latest = steps[steps.length - 1]!.tool
  const running = steps.some((s) => s.tool.state === 'running')
  const failed = steps.filter((s) => s.tool.state === 'failed').length
  const { label, value } = toolParts(latest.name, latest.text)
  const stateClass = running ? 'running' : failed > 0 ? 'failed' : 'done'

  return (
    <div className="tool-computer-group">
      <div className={`tool-line ${stateClass}`}>
        <button
          type="button"
          className="tool-line-toggle"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <code>
            <Icon className="tool-mark" name={toolIconName(running ? latest.name : 'computer_act')} size={14} />
            {running ? (
              <>
                <span className="tool-name">{label}</span>
                {value && <span className="tool-value">{value}</span>}
                <span className="tool-value">· {steps.length} actions</span>
              </>
            ) : (
              <span className="tool-name">{steps.length} desktop actions</span>
            )}
            {failed > 0 && (
              <span className="tool-failed">{failed === steps.length ? 'all failed' : `${failed} failed`}</span>
            )}
            <Icon className={`tool-computer-chevron${open ? ' is-open' : ''}`} name="chevron" size={12} />
          </code>
        </button>
      </div>
      <ToolCollapse open={open}>
        <div className="tool-computer-steps">
          {steps.map((step) => (
            <ToolLine key={step.key} tool={step.tool} sessionId={sessionId} crewBots={crewBots} />
          ))}
        </div>
      </ToolCollapse>
    </div>
  )
}

/** A shape per state, so the step is told apart without leaning on colour. */
const TODO_MARK: Record<TodoStatus, IconName> = {
  pending: 'circle',
  in_progress: 'circle-dot',
  completed: 'check',
}

/** The same three states in words, for whoever cannot see the mark. */
const TODO_STATUS_LABEL: Record<TodoStatus, string> = {
  pending: 'Pending',
  in_progress: 'In progress',
  completed: 'Completed',
}

/**
 * The project's checks, after a turn that wrote. One filled block, no border:
 * the verdict is the first line's colour, and the failing command's own output
 * sits under it in the same block.
 */
function Verification({ ok, text }: { ok: boolean; text: string }) {
  return (
    <div className={`verification-card ${ok ? 'ok' : 'failed'}`}>
      <pre className="verification-text">{text}</pre>
    </div>
  )
}

/**
 * The plan the model is keeping, drawn whole each time it changes: a card that
 * names itself and how far it has got, the current step in the accent so the
 * eye lands on it, a finished one struck through rather than removed.
 */
function TodoList({ items }: { items: TodoItem[] }) {
  const seen = new Map<string, number>()
  const done = items.filter((item) => item.status === 'completed').length
  return (
    <div className="todo-card">
      <div className="todo-head">
        <Icon name="list-check" size={14} />
        <span>Plan</span>
        <span className="todo-count"><strong className="todo-count-done">{done}</strong>/{items.length}</span>
      </div>
      <ul className="todo-list">
        {items.map((item) => {
          const of = `${item.status}\u0000${item.content}`
          const occurrence = seen.get(of) ?? 0
          seen.set(of, occurrence + 1)
          return (
            <li key={`${of}-${occurrence}`} className={`todo-item todo-${item.status}`}>
              <Icon className="todo-mark" name={TODO_MARK[item.status]} size={14} />
              <span className="sr-only">{TODO_STATUS_LABEL[item.status]}</span>
              <span className="todo-text">{item.content}</span>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function SessionCards({
  cards,
  onSelect,
}: {
  cards: SessionCardItem[]
  onSelect(id: string): void
}) {
  return (
    <div className="session-cards-container">
      {cards.map((card) => {
        const hasDistinctTitle = card.title && card.title !== card.id
        return (
          <button
            key={card.id}
            type="button"
            className="session-card"
            onClick={() => onSelect(card.id)}
          >
            <div className="session-card-head">
              <div className="session-card-title-row">
                <span className="session-card-title">{card.title || card.id}</span>
                {hasDistinctTitle && <span className="session-card-id">{card.id}</span>}
              </div>
              <div className="session-card-meta">
                <span>{card.messageCount} {card.messageCount === 1 ? 'msg' : 'msgs'}</span>
                <span>·</span>
                <span>{card.when}</span>
              </div>
            </div>
            {card.summary && <div className="session-card-body">{card.summary}</div>}
          </button>
        )
      })}
    </div>
  )
}

function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

export const MessageList = memo(function MessageList({
  messages,
  thinking,
  onPrompt,
  onAction,
  onFork,
  onQuote,
  onEdit,
  onRegenerate,
  onDismissPending,
  onRestorePending,
  suggestions,
  followUps,
  sessionBot,
  crewBots,
  sessionId,
  busy,
  switchingSession,
}: {
  messages: ChatMessage[]
  thinking: ThinkingDisplay
  onPrompt?(text: string): void
  onAction?(actionId: string, messageId?: string): void
  onFork?(upToTurn: number): void
  /** The words picked out of a reply, to answer them in particular. */
  onQuote?(text: string): void
  /** Edit one of your messages: send the words again from before it. */
  onEdit?(text: string, upToTurn: number): void
  /** Ask again from the prompt that produced the last answer. */
  onRegenerate?(text: string, upToTurn: number): void
  onDismissPending?(id: string): void
  onRestorePending?(id: string): void
  /** What the welcome screen offers; empty until a recent session or generated ideas are present. */
  suggestions?: Suggestion[]
  /** Dynamic quick-reply or follow-up suggestions for the last assistant turn. */
  followUps?: string[]
  /** The bot bound to this direct Session, when chatting directly with a Crew bot. */
  sessionBot?: BotAuthor | null
  /** Live Crew bots so `task` delegations share the exact persisted/seeded avatar. */
  crewBots?: BotAuthor[]
  sessionId?: string
  busy?: boolean
  switchingSession?: boolean
}) {
  if (messages.length === 0) {
    if (switchingSession) {
      const fromCrew = (crewBots ?? []).slice(0, 3).map((bot) => ({ id: bot.id, avatar: botAvatarOf(bot) }))
      const fallbackAvatars: { id: string; avatar: CrewAvatar }[] = [
        { id: 'fallback-0', avatar: { shape: 'orb', eyes: 'happy', accessory: 'sprout', palette: 'peach' } },
        { id: 'fallback-1', avatar: { shape: 'puff', eyes: 'curious', accessory: 'antenna', palette: 'mint' } },
        { id: 'fallback-2', avatar: { shape: 'star', eyes: 'spark', accessory: 'headphones', palette: 'ocean' } },
      ]
      const loadingAvatars = [...fromCrew, ...fallbackAvatars].slice(0, 3)
      return (
        <section className="empty-state" role="status" aria-live="polite">
          <div className="session-loading-bots" aria-hidden="true">
            {loadingAvatars.map((entry) => (
              <BotAvatar key={entry.id} avatar={entry.avatar} size={36} animated />
            ))}
          </div>
          <p className="welcome-description">Loading session…</p>
        </section>
      )
    }
    if (sessionBot) {
      const avatar = botAvatarOf(sessionBot)
      return (
        <section className="empty-state" aria-labelledby="welcome-title">
          <div className="welcome-mark is-bot" style={{ '--bot-tone': botToneOf(avatar) } as CSSProperties} aria-hidden="true">
            <BotAvatar avatar={avatar} size={76} animated />
          </div>
          <h1 id="welcome-title">{sessionBot.name}</h1>
          <p className="welcome-description">
            {sessionBot.handle ? <span className="welcome-bot-handle">@{sessionBot.handle}</span> : `Start a session with ${sessionBot.name}.`}
          </p>
        </section>
      )
    }
    return (
      <section className="empty-state" aria-labelledby="welcome-title">
        <div className="welcome-mark" aria-hidden="true">
          <MiloMark size={34} />
        </div>
        <h1 id="welcome-title">What’s on your mind?</h1>
        <p className="welcome-description">Let’s make something of it.</p>
        {suggestions && suggestions.length > 0 && (
          <div className={`suggestion-grid${suggestions.length === 1 ? ' is-single' : ''}`}>
            {suggestions.map((item) => {
              const isResume = Boolean(item.action?.startsWith('resume:'))
              return (
                <button
                  className={`suggestion ${isResume ? 'is-resume' : ''}`}
                  key={item.title}
                  type="button"
                  onClick={() => (item.action ? onAction?.(item.action) : onPrompt?.(item.prompt ?? ''))}
                >
                  <span className="suggestion-icon"><Icon name={item.icon} size={16} /></span>
                  <span className="suggestion-copy">
                    <span className="suggestion-title">{item.title}</span>
                    <span className="suggestion-detail">{item.detail}</span>
                  </span>
                </button>
              )
            })}
          </div>
        )}
      </section>
    )
  }

  let currentTurn = 0
  const messageTurns = new Map<string, number>()
  const visibleMessages: ChatMessage[] = []
  let lastAssistant: ChatMessage | undefined
  let lastUser: ChatMessage | undefined
  let runningId: string | undefined
  for (const m of messages) {
    if (m.role === 'user' && !m.delivery) currentTurn++
    messageTurns.set(m.id, currentTurn)
    if (hasContent(m)) visibleMessages.push(m)
    if (m.role === 'assistant' && !m.routine && proseOf(m) && !waitIndicator(m.waitPhase)) lastAssistant = m
    if (m.role === 'user' && !m.delivery) lastUser = m
    if (busy && m.role === 'assistant') runningId = m.id
  }

  // What a regenerate would redo: the last answer, with the words that asked for
  // it. Offered only when nothing is running — a turn in flight is not redone.
  const regen = !busy && lastAssistant && lastUser
    ? { id: lastAssistant.id, prompt: proseOf(lastUser), upToTurn: (messageTurns.get(lastUser.id) ?? 1) - 1 }
    : undefined

  return <>
    <div className={`thread-inner${messages[0]?.loaded ? ' is-opened' : ''}`}>
      {visibleMessages.map((message) => (
        <MessageRow
          key={message.id}
          message={message}
          thinking={thinking}
          sessionId={sessionId}
          crewBots={crewBots}
          busy={Boolean(busy)}
          running={message.id === runningId}
          turn={messageTurns.get(message.id) ?? 1}
          onAction={onAction}
          onFork={onFork}
          onEdit={onEdit}
          onRegenerate={onRegenerate}
          onDismissPending={onDismissPending}
          onRestorePending={onRestorePending}
          onQuote={onQuote}
          onSend={onPrompt}
          regenPrompt={message.id === regen?.id ? regen.prompt : undefined}
          regenUpToTurn={message.id === regen?.id ? regen.upToTurn : undefined}
        />
      ))}
      {!busy && followUps && followUps.length > 0 && lastAssistant && visibleMessages[visibleMessages.length - 1]?.id === lastAssistant.id && onPrompt && (
        <section className="follow-ups" aria-label="Suggested replies">
          {followUps.map((item) => (
            <button
              key={item}
              type="button"
              className="follow-up-chip"
              onClick={() => onPrompt(item)}
            >
              <span className="follow-up-chip-icon" aria-hidden="true">
                <Icon name="corner-down-right" size={13} />
              </span>
              <span className="follow-up-chip-text">{item}</span>
            </button>
          ))}
        </section>
      )}
    </div>
    {onQuote && <QuoteButton onQuote={onQuote} />}
  </>
})

/**
 * The way to answer one particular stretch of a reply. While words are picked
 * out inside a message, a small "Quote" stands over them; pressing it hands
 * those words to the composer and clears the selection behind it.
 */
function QuoteButton({ onQuote }: { onQuote?(text: string): void }) {
  const [spot, setSpot] = useState<{ text: string; x: number; y: number } | null>(null)

  useEffect(() => {
    const read = (): void => {
      const selection = window.getSelection()
      const text = selection?.toString().trim() ?? ''
      if (!selection || selection.isCollapsed || !text || selection.rangeCount === 0) { setSpot(null); return }
      const range = selection.getRangeAt(selection.rangeCount - 1)
      const node = range.commonAncestorContainer
      const element = node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement
      // Only words inside one rendered message: a drag across two of them is a
      // copy, not a quotation aimed at a reply.
      if (!element?.closest('.message-prose')) { setSpot(null); return }
      const rect = range.getBoundingClientRect()
      const x = Math.max(52, Math.min(window.innerWidth - 52, rect.left + rect.width / 2))
      const y = rect.top < 56 ? Math.min(window.innerHeight - 40, rect.bottom + 44) : rect.top
      setSpot({ text, x, y })
    }
    const hide = (): void => setSpot(null)
    document.addEventListener('selectionchange', read)
    document.addEventListener('scroll', hide, true)
    return () => {
      document.removeEventListener('selectionchange', read)
      document.removeEventListener('scroll', hide, true)
    }
  }, [])

  if (!spot) return null
  return <button
    className="quote-button"
    type="button"
    style={{ left: spot.x, top: spot.y }}
    onMouseDown={(event) => event.preventDefault()}
    onClick={() => {
      onQuote?.(spot.text)
      window.getSelection()?.removeAllRanges()
      setSpot(null)
    }}
  >
    <Icon name="quote" size={13} /> Quote
  </button>
}

/**
 * A routine's delivery, in the chat it was sent to: a card, not an answer. Nobody in
 * this conversation asked for it, so it signs itself with the routine's name and the
 * time it landed, and what it answered sits under that head. Filled, like the plan
 * and the verification cards — a block is a surface, not a border.
 */
function RoutineCard({ routine, children }: { routine: RoutineDelivery; children: ReactNode }) {
  return <div className={`routine-card${routine.failed ? ' failed' : ''}`}>
    <div className="routine-head">
      <Icon name="repeat" size={14} />
      <span className="routine-name">{routine.name}</span>
      {routine.failed && <span className="routine-failed">failed</span>}
      <span className="routine-time">{formatWhen(routine.at, 'absolute')}</span>
    </div>
    <div className="routine-body">{children}</div>
  </div>
}

/**
 * One message. Memoized by the message object, which keeps its identity until a
 * token actually lands in it — so a streaming answer grows only its own row and
 * leaves every earlier one untouched, instead of reconciling the whole thread on
 * each frame.
 */
const MessageRow = memo(function MessageRow({ message, thinking, sessionId, crewBots, busy, running, turn, onAction, onFork, onEdit, onRegenerate, onDismissPending, onRestorePending, onQuote, onSend, regenPrompt, regenUpToTurn }: {
  message: ChatMessage
  thinking: ThinkingDisplay
  sessionId?: string
  crewBots?: BotAuthor[]
  busy: boolean
  /** The message this turn is still writing; its answer is not ready to act on. */
  running: boolean
  turn: number
  onAction?(actionId: string, messageId?: string): void
  onFork?(upToTurn: number): void
  onEdit?(text: string, upToTurn: number): void
  onRegenerate?(text: string, upToTurn: number): void
  onDismissPending?(id: string): void
  onRestorePending?(id: string): void
  onQuote?(text: string): void
  /** What a generated interface's button sends, as a new turn. */
  onSend?(text: string): void
  regenPrompt?: string
  regenUpToTurn?: number
}) {
  const parts = message.parts
  // A part's place is its identity: parts only ever append, so a running count
  // per kind names each one for as long as the turn streams.
  const seen = new Map<string, number>()
  const keyed = parts.map((part) => {
    const occurrence = seen.get(part.kind) ?? 0
    seen.set(part.kind, occurrence + 1)
    return { part, key: `${part.kind}-${occurrence}` }
  })
  const prose = proseOf(message)
  const waiting = waitIndicator(message.waitPhase)
  // What the message draws, wherever it is placed: a routine's delivery puts all of
  // it inside the card that signs it, and every other message draws it as it is.
  const body = <>
    {message.cards && message.cards.length > 0 ? (
      <SessionCards
        cards={message.cards}
        onSelect={(id) => onAction?.(`resume:${id}`, message.id)}
      />
    ) : (
      toolRows(keyed).map((row, index, rows) => {
        if (row.kind === 'spine') return <ToolRun key={row.key} steps={row.steps} sessionId={sessionId} crewBots={crewBots} />
        const { part, key } = row
        if (part.kind === 'reasoning') {
          // Every thought is on screen; the display only decides whether it
          // arrives open or folded, both one press from the other.
          return <Reasoning key={key} text={part.text} label={part.label} open={thinking === 'expanded'} />
        }
        if (part.kind === 'text') return <Markdown key={key} text={part.text} streaming={running && index === rows.length - 1} />
        if (part.kind === 'tool') return <ToolRun key={key} steps={[{ tool: part.tool, key }]} sessionId={sessionId} crewBots={crewBots} />
        if (part.kind === 'ui') return <GenUi key={key} render={part.render} onSend={onSend} />
        if (part.kind === 'verification') return <Verification key={key} ok={part.ok} text={part.text} />
        return <TodoList key={key} items={part.items} />
      })
    )}
    {message.attachments && message.attachments.length > 0 && <Attachments items={message.attachments} />}
    {Boolean(message.localImages?.length) && <LocalImages files={message.localImages ?? []} />}
    {message.error && <div className="message-bot-error" role="alert">{message.error}</div>}
  </>
  const imageOnly = message.role === 'user' && !message.parts.some((part) => part.kind === 'text' && part.text.trim()) && ((message.attachments?.length && message.attachments.every((item) => item.image)) || message.localImages?.length)
  return <article className={`message ${message.role}${imageOnly ? ' image-only' : ''}${message.loaded ? ' is-loaded' : ''}${running && !waiting ? ' is-streaming' : ''}`}>
    <div className="message-content">
      {message.bot && !message.routine && (() => {
        const liveBot = crewBots?.find((entry) => entry.id === message.bot?.id) ?? message.bot
        return (
          <div className="message-bot-head">
            <BotAvatar avatar={botAvatarOf(liveBot)} state={running ? 'running' : undefined} size={34} />
            <span className="message-bot-name">{liveBot.name}</span>
            {liveBot.handle && <span className="message-bot-handle">@{liveBot.handle}</span>}
          </div>
        )
      })()}
      {message.routine ? <RoutineCard routine={message.routine}>{body}</RoutineCard> : body}
      {message.actions && message.actions.length > 0 && (
        <div className="message-actions">
          {message.actions.map((row) => (
            <div className="action-row" key={row.map((b) => b.id).join('-')}>
              {row.map((btn) => {
                const isIndicator = Boolean(btn.disabled)
                if (isIndicator) {
                  return (
                    <span key={btn.id} className="action-indicator">
                      {btn.label}
                    </span>
                  )
                }
                if (btn.url && isSafeHttpUrl(btn.url)) {
                  return (
                    <a
                      key={btn.id}
                      className={`action-btn ${btn.style ? `action-${btn.style}` : ''}`}
                      href={btn.url}
                      target="_blank"
                      rel="noreferrer noopener"
                    >
                      {btn.label}
                    </a>
                  )
                }
                return (
                  <button
                    key={btn.id}
                    type="button"
                    className={`action-btn ${btn.style ? `action-${btn.style}` : ''}`}
                    onClick={() => onAction?.(btn.id, message.id)}
                  >
                    {btn.label}
                  </button>
                )
              })}
            </div>
          ))}
        </div>
      )}
      {message.role === 'assistant' && prose && !message.routine && !waiting && !running && (
        <div className="message-toolbar">
          <CopyButton text={prose} />
          {onRegenerate && regenPrompt !== undefined && (
            <button
              className="message-tool-btn"
              type="button"
              disabled={busy}
              aria-label="Regenerate this answer"
              onClick={() => onRegenerate(regenPrompt, regenUpToTurn ?? 0)}
            >
              <Icon name="repeat" size={15} />
              <span className="message-tool-label">Regenerate</span>
            </button>
          )}
          <MessageMenu at={message.at} tokens={message.tokens} thoughtMs={message.thoughtMs} prose={prose} raw={message.raw} rawNoOutput={message.rawNoOutput} onFork={onFork} turn={turn} busy={busy} onQuote={onQuote} />
          {message.sources && message.sources.length > 0 && <SourcesButton sources={message.sources} />}
        </div>
      )}
      {waiting && !drawingADraft(parts) && (
        <WaitLine kind={waiting.kind} label={waiting.label} icon={waiting.icon} />
      )}
      {!message.error && message.status && <div className="message-status">{message.status}</div>}
    </div>
    {message.delivery && message.delivery.state !== 'queued' && <div className="message-delivery" role="status">
      <span>{message.delivery.state === 'sending' ? 'Sending…' : message.delivery.detail ?? 'Could not send.'}</span>
      {message.delivery.state === 'failed' && prose && <CopyButton text={prose} />}
      {message.delivery.state === 'failed' && onRestorePending && <button type="button" className="button" onClick={() => onRestorePending(message.id)}>Restore</button>}
      {message.delivery.state === 'failed' && onDismissPending && <button type="button" className="button" onClick={() => onDismissPending(message.id)}>Dismiss</button>}
    </div>}
    {/* The person's own message is a filled bubble: its controls sit under it, not
        inside it, the way the model's sit under its answer. */}
    {message.role === 'user' && !message.delivery && prose && (onEdit || onQuote) && <div className="message-below">
      <div className="message-toolbar">
        {onEdit && <button className="message-tool-btn" type="button" aria-label="Edit this message" onClick={() => onEdit(prose, turn - 1)}>
          <Icon name="edit" size={15} />
          <span className="message-tool-label">Edit</span>
        </button>}
        <MessageMenu at={message.at} prose={prose} onQuote={onQuote} />
      </div>
    </div>}
  </article>
})

/**
 * What the model thought, and how long it took: a summary line, and the thought
 * under it, opened or folded as the display asks. The line is the control either
 * way, so a folded thought is one press from being read.
 *
 * The display is the rule, not a starting point: a change to it reaches every
 * thought on screen, including one the person opened by hand.
 */
function Reasoning({ text, label = 'Thought', open }: { text: string; label?: string; open: boolean }) {
  const [expanded, setExpanded] = useState(open)
  useEffect(() => { setExpanded(open) }, [open])
  return <div className={`reasoning ${expanded ? 'open' : ''}`}>
    <button className="reasoning-summary" type="button" aria-expanded={expanded} aria-label={expanded ? 'Hide thinking' : 'Show thinking'} onClick={() => setExpanded((value) => !value)}>
      {label}
    </button>
    <div className="reasoning-collapse"><div className="reasoning-clip"><div className="reasoning-body">{text}</div></div></div>
  </div>
}

/**
 * What a message is and what can be done with it, behind the three dots: when it was
 * said, what an answer cost (tokens and thinking time, when the turn that produced it is
 * still the one on screen), the session forked up to that answer, and the way to answer
 * it as a whole.
 *
 * The panel is placed against the window rather than the thread: opened near an
 * edge it flips and slides to stay whole instead of spilling off the screen, and
 * a scroll moves it with its button rather than leaving it behind or cutting it
 * at the scroller's edge.
 */
function SourceFavicon({ domain }: { domain: string }): ReactNode {
  const letter = domain.replace(/^www\./i, '').charAt(0).toUpperCase() || '?'
  return (
    <span className="sources-favicon" aria-hidden="true">{letter}</span>
  )
}

function SourcesButton({ sources }: { sources: TurnSource[] }): ReactNode {
  const [open, setOpen] = useState(false)
  const [shown, setShown] = useState(false)
  const [spot, setSpot] = useState<{ up: boolean; left: number; top: number } | null>(null)
  const box = useRef<HTMLDivElement | null>(null)
  const anchor = useRef<HTMLButtonElement | null>(null)
  const panel = useRef<HTMLDivElement | null>(null)

  const previewDomains: string[] = []
  for (const source of sources) {
    if (!previewDomains.includes(source.domain)) {
      previewDomains.push(source.domain)
      if (previewDomains.length === 3) break
    }
  }

  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent): void => {
      if (!box.current?.contains(event.target as Node) && !panel.current?.contains(event.target as Node)) setOpen(false)
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  useEffect(() => {
    if (!open) { setShown(false); return }
    const frame = requestAnimationFrame(() => setShown(true))
    return () => cancelAnimationFrame(frame)
  }, [open])

  useLayoutEffect(() => {
    if (!open) { setSpot(null); return }
    const place = (): void => {
      const from = anchor.current?.getBoundingClientRect()
      const size = panel.current?.getBoundingClientRect()
      if (!from || !size) return
      const margin = 10
      const gap = 8
      const up = from.bottom + gap + size.height > window.innerHeight - margin
      const top = up ? from.top - gap - size.height : from.bottom + gap
      const widest = Math.max(margin, window.innerWidth - size.width - margin)
      setSpot({ up, left: Math.min(Math.max(margin, from.left), widest), top: Math.max(margin, top) })
    }
    let raf: number | null = null
    const schedulePlace = (): void => {
      if (raf !== null) return
      raf = requestAnimationFrame(() => {
        raf = null
        place()
      })
    }
    place()
    window.addEventListener('resize', schedulePlace)
    document.addEventListener('scroll', schedulePlace, true)
    return () => {
      if (raf !== null) cancelAnimationFrame(raf)
      window.removeEventListener('resize', schedulePlace)
      document.removeEventListener('scroll', schedulePlace, true)
    }
  }, [open])

  return (
    <div className="sources-anchor" ref={box}>
      <button
        ref={anchor}
        className={`sources-pill${open ? ' open' : ''}`}
        type="button"
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={`Sources (${sources.length})`}
        onClick={() => setOpen((current) => !current)}
      >
        <span className="sources-favicons">
          {previewDomains.map((domain) => <SourceFavicon key={domain} domain={domain} />)}
        </span>
        <span>Sources</span>
      </button>
      {open && createPortal(
        <div
          className={`sources-menu${shown && spot ? ' in' : ''}${spot?.up ? ' up' : ''}`}
          ref={panel}
          role="menu"
          aria-label="Sources"
          style={spot ? { left: spot.left, top: spot.top } : { left: 0, top: 0 }}
        >
          {sources.map((source) => {
            const title = source.title?.trim()
            const hasTitle = Boolean(title && title.toLowerCase() !== source.domain.toLowerCase())
            return (
              <a
                key={source.url}
                className="sources-item"
                href={source.url}
                target="_blank"
                rel="noreferrer noopener"
                role="menuitem"
                onClick={() => setOpen(false)}
              >
                <SourceFavicon domain={source.domain} />
                <span className="sources-item-copy">
                  <span className="sources-item-title">{hasTitle ? title : source.domain}</span>
                  {hasTitle && <span className="sources-item-domain">{source.domain}</span>}
                </span>
              </a>
            )
          })}
        </div>,
        document.body,
      )}
    </div>
  )
}

function MessageMenu({ at, tokens, thoughtMs, prose, raw, rawNoOutput, onFork, turn, busy, onQuote }: {
  at?: number
  tokens?: { input: number; output: number }
  thoughtMs?: number
  prose: string
  /** The turn copied whole — words, thinking, tool calls and their results. Absent when
   *  the turn is only prose, which the plain Copy already covers. */
  raw?: string
  /** The same turn with the tool results' own text left out — the path it walked.
   *  Absent where it would read as the whole copy, so the second choice is offered only
   *  where it says something the first does not. */
  rawNoOutput?: string
  /** The session forked up to the turn this answer ended. It sits behind the dots with
   *  the rest of what a press can reach rather than in the toolbar, where a fork and a
   *  hover-only label crowded the very menu they belonged to. */
  onFork?(upToTurn: number): void
  /** Which turn this answer belongs to — what a fork copies up to. */
  turn?: number
  busy?: boolean
  onQuote?(text: string): void
}) {
  const [open, setOpen] = useState(false)
  const [copyOpen, setCopyOpen] = useState(false)
  const { state: withState, copy: copyWith } = useCopy(raw ?? '')
  const { state: withoutState, copy: copyWithout } = useCopy(rawNoOutput ?? '')
  const [spot, setSpot] = useState<{ left: number; top: number; up: boolean } | null>(null)
  const [subSpot, setSubSpot] = useState<{ left: number; top: number; leftOf: boolean } | null>(null)
  // Armed one frame after the panel mounts: an element that gets its entrance
  // animation in the very style pass it first appears in does not always travel,
  // so the growth is held a frame and then let go.
  const [shown, setShown] = useState(false)
  const [subShown, setSubShown] = useState(false)
  const box = useRef<HTMLSpanElement>(null)
  const anchor = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const subRow = useRef<HTMLButtonElement>(null)
  const subPanel = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent): void => {
      if (!box.current?.contains(event.target as Node) && !panel.current?.contains(event.target as Node) && !subPanel.current?.contains(event.target as Node)) setOpen(false)
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  useEffect(() => {
    if (!open) { setShown(false); setCopyOpen(false); return }
    const frame = requestAnimationFrame(() => setShown(true))
    return () => cancelAnimationFrame(frame)
  }, [open])

  useEffect(() => {
    if (!copyOpen) { setSubShown(false); return }
    const frame = requestAnimationFrame(() => setSubShown(true))
    return () => cancelAnimationFrame(frame)
  }, [copyOpen])

  useLayoutEffect(() => {
    if (!open) { setSpot(null); return }
    const place = (): void => {
      const from = anchor.current?.getBoundingClientRect()
      const size = panel.current?.getBoundingClientRect()
      if (!from || !size) return
      const margin = 10
      const gap = 8
      // Below when it fits, above otherwise: a menu that is always on screen, and
      // that covers as little of the message it belongs to as the room allows.
      const up = from.bottom + gap + size.height > window.innerHeight - margin
      const top = up ? from.top - gap - size.height : from.bottom + gap
      const widest = Math.max(margin, window.innerWidth - size.width - margin)
      setSpot({ up, left: Math.min(Math.max(margin, from.left), widest), top: Math.max(margin, top) })
    }
    let raf: number | null = null
    const schedulePlace = (): void => {
      if (raf !== null) return
      raf = requestAnimationFrame(() => {
        raf = null
        place()
      })
    }
    place()
    window.addEventListener('resize', schedulePlace)
    document.addEventListener('scroll', schedulePlace, true)
    return () => {
      if (raf !== null) cancelAnimationFrame(raf)
      window.removeEventListener('resize', schedulePlace)
      document.removeEventListener('scroll', schedulePlace, true)
    }
  }, [open])

  useLayoutEffect(() => {
    if (!open || !copyOpen) { setSubSpot(null); return }
    const place = (): void => {
      const from = subRow.current?.getBoundingClientRect()
      const size = subPanel.current?.getBoundingClientRect()
      if (!from || !size) return
      const margin = 10
      const gap = 8
      // Beside the row it belongs to — to the right while that fits, to the left
      // otherwise — so the choices never open over the menu they came from.
      const leftOf = from.right + gap + size.width > window.innerWidth - margin
      const left = leftOf ? from.left - gap - size.width : from.right + gap
      const top = Math.min(Math.max(margin, from.top), Math.max(margin, window.innerHeight - size.height - margin))
      setSubSpot({ left: Math.max(margin, left), top, leftOf })
    }
    let raf: number | null = null
    const schedulePlace = (): void => {
      if (raf !== null) return
      raf = requestAnimationFrame(() => {
        raf = null
        place()
      })
    }
    place()
    window.addEventListener('resize', schedulePlace)
    document.addEventListener('scroll', schedulePlace, true)
    return () => {
      if (raf !== null) cancelAnimationFrame(raf)
      window.removeEventListener('resize', schedulePlace)
      document.removeEventListener('scroll', schedulePlace, true)
    }
  }, [open, copyOpen])

  const thinking = thoughtMs !== undefined && thoughtMs >= 1000
  const hasInfo = at !== undefined || tokens !== undefined || thinking

  return <span className="message-more" ref={box}>
    <button
      ref={anchor}
      className={`message-tool-btn${open ? ' open' : ''}`}
      type="button"
      aria-label="Message actions"
      aria-expanded={open}
      onClick={() => setOpen((value) => !value)}
    >
      <Icon name="dots" size={15} />
      <span className="message-tool-label">Message actions</span>
    </button>
    {open && createPortal(<div
      ref={panel}
      className={`message-menu${shown ? ' in' : ''}${spot?.up ? ' up' : ''}`}
      role="menu"
      aria-label="Message actions"
      style={spot ? { left: spot.left, top: spot.top } : undefined}
    >
      {at !== undefined && <div className="message-menu-row" role="presentation">
        <Icon name="clock" size={14} />
        <span>{formatWhen(at)}</span>
      </div>}
      {tokens && <div className="message-menu-row" role="presentation">
        <Icon name="cpu" size={14} />
        <span>{formatTokens(tokens.input)} in · {formatTokens(tokens.output)} out</span>
      </div>}
      {thinking && <div className="message-menu-row" role="presentation">
        <Icon name="light" size={14} />
        <span>{thoughtLabel(thoughtMs)}</span>
      </div>}
      {hasInfo && (raw || onQuote || onFork) && <div className="message-menu-sep" />}
      {onFork && turn !== undefined && <button
        className="message-menu-action"
        type="button"
        role="menuitem"
        disabled={busy}
        onClick={() => onFork(turn)}
      >
        <Icon name="branch" size={15} />
        <span>Fork session from here</span>
      </button>}
      {/* The copy is one control with two choices, so this row opens them instead of
          copying: with the output is the turn whole, without it the path it walked.
          Either choice leaves the menu open — unlike Quote, which shows its work in the
          composer, a copy has nothing else to say it landed but its own label. */}
      {raw && <button
        ref={subRow}
        className={`message-menu-action has-more${copyOpen ? ' open' : ''}`}
        type="button"
        role="menuitem"
        aria-haspopup="menu"
        aria-expanded={copyOpen}
        onClick={() => setCopyOpen((value) => !value)}
      >
        <Icon name="copy" size={15} />
        <span>Copy raw</span>
        <Icon className="menu-more" name="chevron" size={14} />
      </button>}
      {copyOpen && raw && createPortal(<div
        ref={subPanel}
        className={`message-submenu${subShown ? ' in' : ''}${subSpot?.leftOf ? ' left' : ''}`}
        role="menu"
        aria-label="Copy raw"
        style={subSpot ? { left: subSpot.left, top: subSpot.top } : undefined}
      >
        <button className="message-menu-action" type="button" role="menuitem" onClick={copyWith}>
          <Icon name={withState === 'copied' ? 'check' : 'copy'} size={15} />
          <span>{copyLabelFor(withState, 'With output')}</span>
        </button>
        {rawNoOutput && <button className="message-menu-action" type="button" role="menuitem" onClick={copyWithout}>
          <Icon name={withoutState === 'copied' ? 'check' : 'copy'} size={15} />
          <span>{copyLabelFor(withoutState, 'Without output')}</span>
        </button>}
      </div>, document.body)}
      {onQuote && <button
        className="message-menu-action"
        type="button"
        role="menuitem"
        onClick={() => {
          setOpen(false)
          onQuote(prose)
        }}
      >
        <Icon name="quote" size={15} />
        <span>Quote this message</span>
      </button>}
    </div>, document.body)}
  </span>
}

function CopyButton({ text }: { text: string }) {
  const { state, copy } = useCopy(text)

  return (
    <button
      className={`message-tool-btn${state === 'failed' ? ' failed' : ''}`}
      type="button"
      aria-label={copyLabel(state)}
      onClick={copy}
    >
      <Icon name={state === 'copied' ? 'check' : 'copy'} size={15} />
      <span className="message-tool-label">{state === 'failed' ? 'Copy failed' : state === 'copied' ? 'Copied' : 'Copy'}</span>
    </button>
  )
}

/** What the copy control says, including when it could not copy at all. */
function copyLabel(state: CopyState): string {
  if (state === 'copied') return 'Copied'
  if (state === 'failed') return 'Copy failed — select the text and copy it by hand'
  return 'Copy'
}

/** What a copy choice says: its own name, then the one note a copy has to give. */
function copyLabelFor(state: CopyState, name: string): string {
  if (state === 'copied') return 'Copied'
  if (state === 'failed') return 'Copy raw failed — select the text and copy it by hand'
  return name
}

/**
 * Whether the answer is showing a widget the model has not finished writing. The wait
 * is named only while nothing is arriving; a table filling in front of the person is
 * not a wait, whatever the turn is doing behind it.
 */
function drawingADraft(parts: TranscriptPart[]): boolean {
  for (let at = parts.length - 1; at >= 0; at -= 1) {
    const part = parts[at]!
    if (part.kind === 'ui') return part.draft === true
  }
  return false
}

function hasContent(message: ChatMessage): boolean {
  if (message.parts.some((part) => part.kind === 'text' && part.text.trim())) return true
  if (message.parts.some((part) => part.kind === 'tool' || part.kind === 'todo')) return true
  if (message.parts.some((part) => part.kind === 'ui')) return true
  if (message.parts.some((part) => part.kind === 'reasoning')) return true
  if (message.attachments && message.attachments.length > 0) return true
  if (message.localImages?.length) return true
  if (message.cards && message.cards.length > 0) return true
  if (message.actions && message.actions.length > 0) return true
  if (message.waitPhase !== undefined) return true
  if (message.status) return true
  if (message.error) return true
  return false
}
