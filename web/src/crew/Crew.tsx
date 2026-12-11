import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import type { CrewAvatar, CrewBot } from '../../../src/core/crew.js'
import type { SensorOutcome, TriggerView } from '../../../src/core/triggers/index.js'
import { api } from '../lib/api.js'
import { formatDuration, stripMarkdown } from '../../../src/util/format.ts'
import { message } from '../lib/format.js'
import { Icon } from '../ui/Icons.js'
import { PageHeader } from '../ui/PageHeader.js'
import { SkeletonList } from '../ui/Skeleton.js'
import { Panel } from '../ui/Workspace.js'
import { Field } from '../ui/Form.js'
import { confirm } from '../ui/Confirm.js'
import { Select } from '../ui/Select.js'
import './crew.css'
import { MessageList } from '../chat/MessageList.js'
import { Markdown } from '../chat/Markdown.js'
import type { ChatMessage } from '../chat/message.js'
import type { TranscriptMessage } from '@protocol'
import {
  normalizeBotHandle,
  shuffleBotAvatar,
  slugifyBotHandle,
} from '../../../src/core/crew-avatars.js'
import {
  ACCESSORY_LABELS,
  BotAvatar,
  botAvatarOf,
  botToneOf,
  COLOR_PALETTES,
  CREW_AVATAR_ACCESSORIES,
  CREW_AVATAR_EYES,
  CREW_AVATAR_SHAPES,
  EYES_LABELS,
  SHAPE_LABELS,
} from './BotAvatar.js'
import { colorPalettePreset } from '../theme/palettes.js'

const BOT_ROLE_STARTERS = [
  {
    name: 'Researcher',
    icon: 'search' as const,
    summary: 'Verify sources, compare options, and report concisely.',
    instructions: 'Verify facts against primary sources or files before concluding. Compare trade-offs clearly and keep reports concise with concrete findings.',
  },
  {
    name: 'Code reviewer',
    icon: 'shield' as const,
    summary: 'Inspect changes for edge cases and missing tests.',
    instructions: 'Review diffs for correctness, edge cases, regressions, and missing tests. Report concrete issues first with exact file references.',
  },
  {
    name: 'Planner',
    icon: 'list-check' as const,
    summary: 'Break goals into steps, risks, and next actions.',
    instructions: 'Turn open-ended goals into ordered, actionable steps. Surface dependencies, open questions, and risks before execution.',
  },
]

function formatTiming(startedAt?: number, finishedAt?: number): string {
  if (!startedAt) return ''
  const when = new Date(startedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  if (finishedAt && finishedAt >= startedAt) {
    return `${when} · ${formatDuration(finishedAt - startedAt)}`
  }
  return when
}

export type CrewRoute =
  | { kind: 'bot'; id: string }
  | null

export function Crew({
  tick = 0,
  onChatWithBot,
  route: controlledRoute,
  onRoute,
}: {
  tick?: number
  onChatWithBot?: (botId: string) => void
  route?: CrewRoute
  onRoute?: (next: CrewRoute) => void
}) {
  const [bots, setBots] = useState<CrewBot[] | null>(null)
  const [localRoute, setLocalRoute] = useState<CrewRoute>(null)
  const route = controlledRoute !== undefined ? controlledRoute : localRoute
  const setRoute = useCallback(
    (next: CrewRoute) => {
      if (onRoute) onRoute(next)
      else setLocalRoute(next)
    },
    [onRoute],
  )
  const selected = route?.kind === 'bot' ? route.id : null
  const [customizing, setCustomizing] = useState(false)
  const [editing, setEditing] = useState(false)
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')
  const [newHandle, setNewHandle] = useState('')
  const [newInstructions, setNewInstructions] = useState('')
  const [newAvatar, setNewAvatar] = useState<CrewAvatar>(() => shuffleBotAvatar())
  const [name, setName] = useState('')
  const [handle, setHandle] = useState('')
  const [instructions, setInstructions] = useState('')
  const [guidance, setGuidance] = useState('')
  const [transcript, setTranscript] = useState<ChatMessage[] | null>(null)
  const [runError, setRunError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [refreshError, setRefreshError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [showArchived, setShowArchived] = useState(false)
  const [query, setQuery] = useState('')
  const [triggers, setTriggers] = useState<TriggerView[]>([])
  const [openTriggerRun, setOpenTriggerRun] = useState<string | null>(null)
  const [expandedTriggers, setExpandedTriggers] = useState<string[]>([])
  const [creatingTrigger, setCreatingTrigger] = useState(false)
  const [triggerName, setTriggerName] = useState('')
  const [triggerSourceKind, setTriggerSourceKind] = useState<'schedule' | 'mail' | 'command' | 'mcp' | 'webhook'>('schedule')
  const [triggerScheduleType, setTriggerScheduleType] = useState<'every' | 'at'>('every')
  const [triggerEvery, setTriggerEvery] = useState('15m')
  const [triggerAt, setTriggerAt] = useState('08:00')
  const [triggerQuery, setTriggerQuery] = useState('')
  const [triggerCommand, setTriggerCommand] = useState('')
  const [triggerCommandCwd, setTriggerCommandCwd] = useState('')
  const [triggerMcpServer, setTriggerMcpServer] = useState('')
  const [triggerMcpTool, setTriggerMcpTool] = useState('')
  const [triggerMcpArgs, setTriggerMcpArgs] = useState('')
  const [triggerMcpItemsPath, setTriggerMcpItemsPath] = useState('')
  const [triggerMcpKeyField, setTriggerMcpKeyField] = useState('')
  const [triggerMcpSummaryField, setTriggerMcpSummaryField] = useState('')
  const [triggerEveryMinutes, setTriggerEveryMinutes] = useState('5')
  const [triggerKeyPath, setTriggerKeyPath] = useState('')
  const [triggerSummaryPath, setTriggerSummaryPath] = useState('')
  const [triggerPrompt, setTriggerPrompt] = useState('')
  const [triggerMode, setTriggerMode] = useState<'per-item' | 'digest'>('per-item')
  const [triggerSilent, setTriggerSilent] = useState(false)
  const [triggerGateway, setTriggerGateway] = useState<'none' | 'web' | 'telegram' | 'discord'>('none')
  const [triggerChatId, setTriggerChatId] = useState('')
  const [triggerAllow, setTriggerAllow] = useState('')
  const [triggerTesting, setTriggerTesting] = useState(false)
  const [triggerTestResult, setTriggerTestResult] = useState<SensorOutcome | null>(null)
  const [triggerTestsById, setTriggerTestsById] = useState<Record<string, SensorOutcome>>({})
  const [triggerBusyId, setTriggerBusyId] = useState<string | null>(null)
  const [webhookSecretBanner, setWebhookSecretBanner] = useState<{ botId: string; name: string; path: string; secret: string } | null>(null)
  const [copiedSecret, setCopiedSecret] = useState(false)
  const generation = useRef(0)

  const openBot = (entry: CrewBot) => {
    setCreating(false)
    setCreatingTrigger(false)
    setTriggerTestResult(null)
    setOpenTriggerRun(null)
    setRoute({ kind: 'bot', id: entry.id })
    setName(entry.name)
    setHandle(entry.handle ?? '')
    setInstructions(entry.instructions ?? '')
    setGuidance('')
    setCustomizing(false)
    setEditing(false)
  }

  const refresh = useCallback(async (signal?: AbortSignal) => {
    const mine = ++generation.current
    const [botsResult, triggersResult] = await Promise.allSettled([
      api<CrewBot[]>('crew', { includeArchived: true }, signal),
      api<TriggerView[]>('bot-triggers', undefined, signal),
    ])
    if (mine !== generation.current) return
    const aborted = [botsResult, triggersResult].some(
      (result) => result.status === 'rejected' && result.reason instanceof DOMException && result.reason.name === 'AbortError',
    )
    if (aborted) return
    if (botsResult.status === 'fulfilled') setBots(botsResult.value)
    if (triggersResult.status === 'fulfilled') setTriggers(triggersResult.value)
    const failed = [botsResult, triggersResult].find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    )
    setRefreshError(failed ? message(failed.reason) : null)
  }, [])

  useEffect(() => {
    let controller: AbortController | null = null
    const pull = () => {
      if (document.visibilityState === 'hidden') return
      controller?.abort()
      controller = new AbortController()
      void refresh(controller.signal)
    }
    pull()
    const timer = window.setInterval(pull, 3000)
    const onVisibility = () => { if (document.visibilityState === 'visible') pull() }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
      controller?.abort()
    }
  }, [refresh])

  useEffect(() => {
    if (!tick || document.visibilityState === 'hidden') return
    const controller = new AbortController()
    void refresh(controller.signal)
    return () => controller.abort()
  }, [refresh, tick])

  useEffect(() => {
    if (!openTriggerRun) { setTranscript(null); setRunError(null); return }
    const controller = new AbortController()
    setTranscript(null)
    setRunError(null)
    void api<TranscriptMessage[]>('run-transcript', { id: openTriggerRun }, controller.signal)
      .then((messages) => { if (!controller.signal.aborted) setTranscript(messages.map((entry, index) => ({ ...entry, id: `run-${index}` }))) })
      .catch((cause) => { if (!controller.signal.aborted) setRunError(message(cause)) })
    return () => controller.abort()
  }, [openTriggerRun])

  const bot = bots?.find((entry) => entry.id === selected)
  const botAvatar = bot ? botAvatarOf(bot) : null
  const botState = bot?.assignments.at(-1)?.state
  const botRunning = bot?.assignments.some((entry) => entry.state === 'running') ?? false
  const botTriggers = bot ? triggers.filter((entry) => entry.botId === bot.id) : []
  const needle = query.trim().toLowerCase()
  const matching = (bots ?? []).filter((entry) => !needle || [entry.name, entry.handle, entry.instructions, entry.assignments.at(-1)?.mission].some((text) => text?.toLowerCase().includes(needle)))
  const activeBots = matching.filter((entry) => entry.archivedAt === undefined)
  const archivedBots = matching.filter((entry) => entry.archivedAt !== undefined)

  const renderBotCard = (entry: CrewBot) => {
    const last = entry.assignments.at(-1)
    const avatar = botAvatarOf(entry)
    const entryTriggers = triggers.filter((item) => item.botId === entry.id)
    const erroredTriggers = entryTriggers.filter((item) => item.status === 'error').length
    const activeTriggers = entryTriggers.filter((item) => item.enabled).length
    return <button className={`crew-bot-card ${last?.state === 'running' ? 'is-running' : ''} ${entry.archivedAt !== undefined ? 'is-archived' : ''}`} type="button" key={entry.id} onClick={() => openBot(entry)}>
      <div className="crew-bot-card-top">
        <span className="crew-bot-stage" style={{ '--bot-tone': botToneOf(avatar) } as CSSProperties}>
          <BotAvatar avatar={avatar} state={last?.state} size={62} />
        </span>
        <div className="crew-bot-card-identity">
          <div className="crew-card-head">
            <span className="routine-row-name">{entry.name}</span>
            {last?.state && last.state !== 'completed' && <span className={`crew-badge ${last.state}`}>{last.state}</span>}
          </div>
          <span className="crew-bot-card-model">
            {entry.handle && entry.archivedAt === undefined ? `@${entry.handle}` : SHAPE_LABELS[avatar.shape]}
          </span>
        </div>
      </div>
      {entry.instructions && !last?.mission && <p className="crew-instructions-preview">{stripMarkdown(entry.instructions)}</p>}
      {last?.mission && <p className="crew-bot-card-mission">{stripMarkdown(last.mission)}</p>}
      {(last || entryTriggers.length > 0) && <div className="crew-bot-card-foot-row">
        {last ? <span className="crew-bot-card-foot">{formatTiming(last.startedAt, last.finishedAt)}</span> : <span />}
        {entryTriggers.length > 0 && <span className="crew-trigger-count">
          <span className={`crew-trigger-dot ${erroredTriggers > 0 ? 'error' : activeTriggers > 0 ? 'active' : ''}`} />
          <span>{erroredTriggers > 0 ? `${erroredTriggers} trigger error` : `${activeTriggers}/${entryTriggers.length} ${entryTriggers.length === 1 ? 'trigger' : 'triggers'}`}</span>
        </span>}
      </div>}
    </button>
  }

  async function createBot() {
    if (!newName.trim()) return
    setSaving(true)
    try {
      const created = await api<CrewBot>('crew-create', {
        name: newName,
        ...(newHandle.trim() ? { handle: newHandle } : {}),
        ...(newInstructions.trim() ? { instructions: newInstructions } : {}),
        avatar: newAvatar,
      })
      generation.current += 1
      setBots((current) => [created, ...(current ?? [])])
      setCreating(false)
      setNewName('')
      setNewHandle('')
      setNewInstructions('')
      openBot(created)
      setError(null)
    }
    catch (cause) { setError(message(cause)) }
    finally { setSaving(false) }
  }
  async function saveProfile() {
    if (!bot || !name.trim()) return
    setSaving(true)
    try {
      const updated = await api<CrewBot>('crew-update', {
        id: bot.id,
        name,
        handle,
        instructions,
      })
      generation.current += 1
      setBots((current) => current?.map((item) => (item.id === updated.id ? updated : item)) ?? current)
      setName(updated.name)
      setHandle(updated.handle ?? '')
      setInstructions(updated.instructions ?? '')
      setEditing(false)
      setError(null)
    }
    catch (cause) { setError(message(cause)) }
    finally { setSaving(false) }
  }
  async function updateAvatar(patch: Partial<CrewAvatar> | { shuffle: true }) {
    if (!bot) return
    setSaving(true)
    try {
      const updated = await api<CrewBot>('crew-avatar', { id: bot.id, ...patch })
      generation.current += 1
      setBots((current) => current?.map((item) => (item.id === updated.id ? updated : item)) ?? current)
      setError(null)
    }
    catch (cause) { setError(message(cause)) }
    finally { setSaving(false) }
  }
  async function stop() {
    if (!bot) return
    setSaving(true)
    try { await api('crew-stop', { id: bot.id }); await refresh() }
    catch (cause) { setError(message(cause)) }
    finally { setSaving(false) }
  }
  async function guide() {
    if (!bot || !guidance.trim()) return
    setSaving(true)
    try { await api('crew-guide', { id: bot.id, text: guidance }); setGuidance(''); await refresh() }
    catch (cause) { setError(message(cause)) }
    finally { setSaving(false) }
  }
  async function keepBot() {
    if (!bot) return
    setSaving(true)
    try {
      const updated = await api<CrewBot>('crew-keep', { id: bot.id })
      generation.current += 1
      setBots((current) => current?.map((item) => (item.id === updated.id ? updated : item)) ?? current)
      setError(null)
    }
    catch (cause) { setError(message(cause)) }
    finally { setSaving(false) }
  }
  async function removeBot() {
    if (!bot || botRunning) return
    if (!(await confirm({
      title: 'Remove bot?',
      message: `Remove bot “${bot.name}” and its assignment history?`,
      confirmLabel: 'Remove',
      tone: 'danger',
    }))) return
    setSaving(true)
    try {
      await api('crew-remove', { id: bot.id })
      generation.current += 1
      setBots((current) => current?.filter((item) => item.id !== bot.id) ?? current)
      setRoute(null)
      setCustomizing(false)
      setEditing(false)
      setError(null)
    }
    catch (cause) { setError(message(cause)) }
    finally { setSaving(false) }
  }

  const resetTriggerForm = () => {
    setTriggerName('')
    setTriggerSourceKind('schedule')
    setTriggerScheduleType('every')
    setTriggerEvery('15m')
    setTriggerAt('08:00')
    setTriggerQuery('')
    setTriggerCommand('')
    setTriggerCommandCwd('')
    setTriggerMcpServer('')
    setTriggerMcpTool('')
    setTriggerMcpArgs('')
    setTriggerMcpItemsPath('')
    setTriggerMcpKeyField('')
    setTriggerMcpSummaryField('')
    setTriggerEveryMinutes('5')
    setTriggerKeyPath('')
    setTriggerSummaryPath('')
    setTriggerPrompt('')
    setTriggerMode('per-item')
    setTriggerSilent(false)
    setTriggerGateway('none')
    setTriggerChatId('')
    setTriggerAllow('')
    setTriggerTestResult(null)
  }

  const buildTriggerSourcePayload = (): Record<string, unknown> => {
    const minutes = Number(triggerEveryMinutes)
    const everyMinutes = Number.isFinite(minutes) && minutes >= 1 && minutes <= 1440 ? minutes : 5
    if (triggerSourceKind === 'schedule') {
      return {
        sourceKind: 'schedule',
        ...(triggerScheduleType === 'every' ? { every: triggerEvery.trim() } : { at: triggerAt.trim() }),
      }
    }
    if (triggerSourceKind === 'mail') {
      return { sourceKind: 'mail', query: triggerQuery.trim(), everyMinutes }
    }
    if (triggerSourceKind === 'command') {
      return {
        sourceKind: 'command',
        command: triggerCommand.trim(),
        ...(triggerCommandCwd.trim() ? { cwd: triggerCommandCwd.trim() } : {}),
        everyMinutes,
      }
    }
    if (triggerSourceKind === 'mcp') {
      return {
        sourceKind: 'mcp',
        server: triggerMcpServer.trim(),
        tool: triggerMcpTool.trim(),
        ...(triggerMcpArgs.trim() ? { args: triggerMcpArgs.trim() } : {}),
        ...(triggerMcpItemsPath.trim() ? { itemsPath: triggerMcpItemsPath.trim() } : {}),
        ...(triggerMcpKeyField.trim() ? { keyField: triggerMcpKeyField.trim() } : {}),
        ...(triggerMcpSummaryField.trim() ? { summaryField: triggerMcpSummaryField.trim() } : {}),
        everyMinutes,
      }
    }
    return {
      sourceKind: 'webhook',
      ...(triggerKeyPath.trim() ? { keyPath: triggerKeyPath.trim() } : {}),
      ...(triggerSummaryPath.trim() ? { summaryPath: triggerSummaryPath.trim() } : {}),
    }
  }

  async function testNewTrigger() {
    setTriggerTesting(true)
    try {
      const outcome = await api<SensorOutcome>('bot-trigger-test', buildTriggerSourcePayload())
      setTriggerTestResult(outcome)
      setError(null)
    } catch (cause) {
      setError(message(cause))
    } finally {
      setTriggerTesting(false)
    }
  }

  async function createBotTrigger() {
    if (!bot || !triggerName.trim()) return
    setSaving(true)
    try {
      const allow = triggerAllow
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean)
      const target = triggerGateway === 'none'
        ? { gateway: 'none' }
        : { gateway: triggerGateway, chatId: triggerChatId.trim() }
      const created = await api<{ trigger: TriggerView; webhookSecret?: string }>('bot-trigger-create', {
        botId: bot.id,
        name: triggerName.trim(),
        ...buildTriggerSourcePayload(),
        ...(triggerPrompt.trim() ? { prompt: triggerPrompt.trim() } : {}),
        mode: triggerMode,
        silent: triggerSilent,
        target,
        allow,
      })
      generation.current += 1
      setTriggers((current) => [created.trigger, ...current])
      if (created.webhookSecret && created.trigger.source.kind === 'webhook') {
        setWebhookSecretBanner({
          botId: bot.id,
          name: created.trigger.name,
          path: created.trigger.source.path,
          secret: created.webhookSecret,
        })
        setCopiedSecret(false)
      }
      resetTriggerForm()
      setCreatingTrigger(false)
      setError(null)
    } catch (cause) {
      setError(message(cause))
    } finally {
      setSaving(false)
    }
  }

  async function controlBotTrigger(id: string, action: 'pause' | 'resume') {
    setTriggerBusyId(id)
    try {
      const updated = await api<TriggerView>('bot-trigger-control', { id, action })
      generation.current += 1
      setTriggers((current) => current.map((item) => (item.id === updated.id ? updated : item)))
      setError(null)
    } catch (cause) {
      setError(message(cause))
    } finally {
      setTriggerBusyId(null)
    }
  }

  async function testExistingTrigger(id: string) {
    setTriggerBusyId(id)
    try {
      const outcome = await api<SensorOutcome>('bot-trigger-test', { id })
      setTriggerTestsById((current) => ({ ...current, [id]: outcome }))
      setError(null)
    } catch (cause) {
      setError(message(cause))
    } finally {
      setTriggerBusyId(null)
    }
  }

  async function fireBotTrigger(id: string) {
    setTriggerBusyId(id)
    try {
      await api('bot-trigger-fire', { id })
      await refresh()
      setExpandedTriggers((current) => (current.includes(id) ? current : [...current, id]))
      setError(null)
    } catch (cause) {
      setError(message(cause))
    } finally {
      setTriggerBusyId(null)
    }
  }

  async function rotateBotTriggerSecret(trigger: TriggerView) {
    if (!(await confirm({
      title: 'Rotate webhook secret?',
      message: `Rotate the webhook secret for “${trigger.name}”? Existing webhook callers using the old secret will get 401 until updated.`,
      confirmLabel: 'Rotate secret',
    }))) return
    setTriggerBusyId(trigger.id)
    try {
      const rotated = await api<{ trigger: TriggerView; webhookSecret: string }>('bot-trigger-rotate-secret', { id: trigger.id })
      generation.current += 1
      setTriggers((current) => current.map((item) => (item.id === rotated.trigger.id ? rotated.trigger : item)))
      if (rotated.trigger.source.kind === 'webhook') {
        setWebhookSecretBanner({
          botId: rotated.trigger.botId,
          name: rotated.trigger.name,
          path: rotated.trigger.source.path,
          secret: rotated.webhookSecret,
        })
        setCopiedSecret(false)
      }
      setError(null)
    } catch (cause) {
      setError(message(cause))
    } finally {
      setTriggerBusyId(null)
    }
  }

  async function removeBotTrigger(trigger: TriggerView) {
    if (!(await confirm({
      title: 'Remove trigger?',
      message: `Remove trigger “${trigger.name}”? Its schedule or webhook stops immediately.`,
      confirmLabel: 'Remove',
      tone: 'danger',
    }))) return
    setTriggerBusyId(trigger.id)
    try {
      await api('bot-trigger-remove', { id: trigger.id })
      generation.current += 1
      setTriggers((current) => current.filter((item) => item.id !== trigger.id))
      if (webhookSecretBanner?.name === trigger.name && webhookSecretBanner?.botId === trigger.botId) {
        setWebhookSecretBanner(null)
      }
      setError(null)
    } catch (cause) {
      setError(message(cause))
    } finally {
      setTriggerBusyId(null)
    }
  }

  const toggleTriggerRuns = (id: string) => {
    setExpandedTriggers((current) => (current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id]))
  }

  const copySecret = async (secret: string) => {
    try {
      await navigator.clipboard.writeText(secret)
      setCopiedSecret(true)
    } catch {
      setCopiedSecret(false)
    }
  }

  const openCreate = () => {
    setError(null)
    setNewName('')
    setNewHandle('')
    setNewInstructions('')
    setNewAvatar(shuffleBotAvatar())
    setCreating(true)
  }

  const head = bot
    ? <PageHeader title={bot.name} description="Bot triggers, assignments, and appearance." back={<button className="settings-back" type="button" onClick={() => { setRoute(null); setCustomizing(false); setEditing(false); setCreatingTrigger(false); setOpenTriggerRun(null) }}><Icon name="arrow-left" /><span>Crew</span></button>} />
    : <PageHeader title="Crew" description="Bots you can chat with, automate with triggers, or delegate tasks to." />

  return <div className={`crew-page ${bot ? 'is-bot' : 'is-list'}`}><Panel head={head}>
    {((!creating && error) || (refreshError && bots !== null)) && <div className="panel-state" role="alert">{(!creating && error) || refreshError}{!creating && error && <button className="button" type="button" onClick={() => setError(null)}>Dismiss</button>}</div>}
    {bots === null
      ? (refreshError
        ? <div className="panel-state" role="alert">
            <span>{refreshError}</span>
            <button className="button" type="button" onClick={() => void refresh()}>Retry</button>
          </div>
        : <SkeletonList rows={4} label="Loading Crew…" />)
      : !creating && bots.length === 0 ? <div className="panel-empty">
      <h3>No bots yet</h3>
      <p className="panel-empty-copy">Create a bot with permanent instructions to chat with it or mention it with @, or ask Milo to delegate a task.</p>
      <button className="button primary" type="button" onClick={() => setCreating(true)}>New bot</button>
    </div> : bot && botAvatar ? <div className="crew-bot-layout"><div className="crew-bot-side">
      <div className="crew-bot-hero">
        <span className="crew-bot-stage is-hero" style={{ '--bot-tone': botToneOf(botAvatar) } as CSSProperties}>
          <BotAvatar avatar={botAvatar} state={botState} size={92} animated />
        </span>
        <div className="crew-bot-hero-main">
          <div className="crew-card-head">
            <h3>{bot.name}</h3>
            <div className="crew-card-meta-group">
              {bot.archivedAt !== undefined && <span className="crew-badge">archived</span>}
              {botState && <span className={`crew-badge ${botState}`}>{botState}</span>}
            </div>
          </div>
          {bot.handle && <span className="crew-handle">@{bot.handle}</span>}
          <div className="crew-hero-actions">
            {bot.archivedAt !== undefined
              ? <button className="button primary" type="button" disabled={saving} onClick={() => void keepBot()}><Icon name="plus" size={14} /><span>Keep in Crew</span></button>
              : onChatWithBot && <button className="button primary" type="button" disabled={saving} onClick={() => onChatWithBot(bot.id)}><Icon name="send" size={14} /><span>Chat with bot</span></button>}
            <div className="crew-hero-secondary">
              <button className="button" type="button" onClick={() => setEditing((current) => !current)}><Icon name={editing ? 'check' : 'edit'} size={14} /><span>{editing ? 'Close editor' : 'Edit profile'}</span></button>
              <button className="button" type="button" onClick={() => setCustomizing((current) => !current)}><Icon name={customizing ? 'check' : 'palette'} size={14} /><span>{customizing ? 'Done' : 'Customize'}</span></button>
            </div>
            <button
              className="button danger crew-remove-button"
              type="button"
              disabled={saving || botRunning}
              title={botRunning ? 'Stop the bot before removing it.' : 'Remove this bot and its assignment history'}
              onClick={() => void removeBot()}
            >
              <Icon name="trash" size={14} />
              <span>Remove bot</span>
            </button>
          </div>
        </div>
      </div>
      {!editing && bot.instructions && <section className="crew-profile-card"><span className="crew-avatar-label">Instructions</span><p className="crew-instructions-full">{bot.instructions}</p></section>}
      {editing && <form className="crew-profile-card" onSubmit={(event) => { event.preventDefault(); void saveProfile() }}>
        <div className="crew-profile-grid">
          <Field label="Display name"><input value={name} onChange={(event) => setName(event.target.value)} placeholder="Bot display name" /></Field>
          <Field label="Mention handle (@name)"><input value={handle} onChange={(event) => setHandle(event.target.value)} placeholder="e.g. researcher" /></Field>
        </div>
        <Field label="Permanent instructions">
          <textarea value={instructions} onChange={(event) => setInstructions(event.target.value)} placeholder="Define this bot's role, perspective, and style. Folder rules and Session permissions still apply." />
        </Field>
        <div className="crew-actions-row">
          <button
            className="button primary"
            type="submit"
            disabled={
              saving ||
              !name.trim() ||
              (name.trim() === bot.name &&
                handle.trim().replace(/^@+/, '').toLowerCase() === (bot.handle ?? '') &&
                instructions.trim() === (bot.instructions ?? ''))
            }
          >
            Save profile
          </button>
        </div>
      </form>}
      {customizing && <section className="crew-avatar-studio" aria-label="Bot appearance">
        <button className="button crew-shuffle-button" type="button" disabled={saving} onClick={() => void updateAvatar({ shuffle: true })}><Icon name="shuffle" size={14} /><span>Shuffle avatar</span></button>
        <div className="crew-avatar-group">
          <span className="crew-avatar-label">Shape</span>
          <div className="crew-avatar-choices">
            {CREW_AVATAR_SHAPES.map((shape) => <button key={shape} type="button" aria-pressed={botAvatar.shape === shape} className={`crew-avatar-choice ${botAvatar.shape === shape ? 'active' : ''}`} disabled={saving} onClick={() => void updateAvatar({ shape })}><BotAvatar avatar={{ ...botAvatar, shape }} size={34} /><span>{SHAPE_LABELS[shape]}</span></button>)}
          </div>
        </div>
        <div className="crew-avatar-group">
          <span className="crew-avatar-label">Eyes</span>
          <div className="crew-avatar-choices">
            {CREW_AVATAR_EYES.map((eyes) => <button key={eyes} type="button" aria-pressed={botAvatar.eyes === eyes} className={`crew-avatar-choice ${botAvatar.eyes === eyes ? 'active' : ''}`} disabled={saving} onClick={() => void updateAvatar({ eyes })}><BotAvatar avatar={{ ...botAvatar, eyes }} size={34} /><span>{EYES_LABELS[eyes]}</span></button>)}
          </div>
        </div>
        <div className="crew-avatar-group">
          <span className="crew-avatar-label">Accessory</span>
          <div className="crew-avatar-choices">
            {CREW_AVATAR_ACCESSORIES.map((accessory) => <button key={accessory} type="button" aria-pressed={botAvatar.accessory === accessory} className={`crew-avatar-choice ${botAvatar.accessory === accessory ? 'active' : ''}`} disabled={saving} onClick={() => void updateAvatar({ accessory })}><BotAvatar avatar={{ ...botAvatar, accessory }} size={34} /><span>{ACCESSORY_LABELS[accessory]}</span></button>)}
          </div>
        </div>
        <div className="crew-avatar-group">
          <span className="crew-avatar-label">Color</span>
          <div className="crew-avatar-choices">
            {COLOR_PALETTES.map((palette) => {
              const [top, bottom] = colorPalettePreset(palette.id).logoColors
              return <button key={palette.id} type="button" aria-pressed={botAvatar.palette === palette.id} className={`crew-avatar-choice ${botAvatar.palette === palette.id ? 'active' : ''}`} disabled={saving} onClick={() => void updateAvatar({ palette: palette.id })}><span className="crew-color-dot" style={{ background: `linear-gradient(135deg, ${top}, ${bottom})` }} /><span>{palette.label}</span></button>
            })}
          </div>
        </div>
      </section>}
      </div><div className="crew-bot-main">
      {bot.assignments.some((entry) => entry.state === 'running') && <div className="crew-live-bar">
        {bot.assignments.some((entry) => entry.state === 'running' && !entry.stopRequestedAt) && <form className="crew-inline-form crew-guide-form" onSubmit={(event) => { event.preventDefault(); void guide() }}>
          <label htmlFor="crew-guidance">Guide bot</label>
          <input id="crew-guidance" value={guidance} onChange={(event) => setGuidance(event.target.value)} placeholder={`Steer ${bot.name} on its next step…`} />
          <button className="button primary" type="submit" disabled={saving || !guidance.trim()}>Send</button>
        </form>}
        {(() => {
          const stopping = bot.assignments.some((entry) => entry.state === 'running' && Boolean(entry.stopRequestedAt))
          return <button className="button danger" type="button" onClick={() => void stop()} disabled={saving || stopping}>{stopping ? 'Stopping…' : 'Stop bot'}</button>
        })()}
      </div>}
      <div className="crew-section-head">
        <h3>Triggers <span className="crew-count">{botTriggers.length}</span></h3>
        <button
          className="button primary"
          type="button"
          onClick={() => {
            if (creatingTrigger) {
              setCreatingTrigger(false)
              setTriggerTestResult(null)
            } else {
              resetTriggerForm()
              setCreatingTrigger(true)
            }
          }}
        >
          <Icon name={creatingTrigger ? 'x' : 'plus'} size={14} />
          <span>{creatingTrigger ? 'Cancel' : 'New trigger'}</span>
        </button>
      </div>

      {webhookSecretBanner && webhookSecretBanner.botId === bot.id && <section className="crew-secret-banner" role="status">
        <div className="crew-card-head">
          <strong>Webhook secret for {webhookSecretBanner.name}</strong>
          <span className="crew-badge">Shown once</span>
        </div>
        <span className="routine-row-meta">Send POST requests with Authorization: Bearer &lt;secret&gt; or X-Milo-Hook-Secret: &lt;secret&gt;.</span>
        <div className="crew-secret-row">
          <code>POST {webhookSecretBanner.path}</code>
        </div>
        <div className="crew-secret-row">
          <code>{webhookSecretBanner.secret}</code>
          <div className="crew-secret-actions">
            <button className="button" type="button" onClick={() => void copySecret(webhookSecretBanner.secret)}>
              <Icon name={copiedSecret ? 'check' : 'copy'} size={14} />
              <span>{copiedSecret ? 'Copied' : 'Copy secret'}</span>
            </button>
            <button className="button" type="button" onClick={() => setWebhookSecretBanner(null)}>Dismiss</button>
          </div>
        </div>
      </section>}

      {creatingTrigger && <form className="crew-trigger-form" onSubmit={(event) => { event.preventDefault(); void createBotTrigger() }}>
        <div className="crew-trigger-grid">
          <Field label="Trigger name">
            <input value={triggerName} onChange={(event) => setTriggerName(event.target.value)} placeholder="e.g. Watch incoming claims" />
          </Field>
          <Field label="Source">
            <Select
              label="Source"
              value={triggerSourceKind}
              onChange={(value) => {
                setTriggerSourceKind(value as 'schedule' | 'mail' | 'command' | 'mcp' | 'webhook')
                setTriggerTestResult(null)
              }}
              choices={[
                { value: 'schedule', label: 'Schedule' },
                { value: 'mail', label: 'Mail (Gmail search)' },
                { value: 'command', label: 'Command' },
                { value: 'mcp', label: 'MCP (read-only tool)' },
                { value: 'webhook', label: 'Webhook (HTTP POST)' },
              ]}
            />
          </Field>
        </div>

        {triggerSourceKind === 'schedule' && <div className="crew-trigger-grid">
          <Field label="Schedule type">
            <Select
              label="Schedule type"
              value={triggerScheduleType}
              onChange={(value) => setTriggerScheduleType(value as 'every' | 'at')}
              choices={[
                { value: 'every', label: 'Recurring interval' },
                { value: 'at', label: 'Daily clock time' },
              ]}
            />
          </Field>
          {triggerScheduleType === 'every' ? <Field label="Interval (e.g. 15m, 2h)">
            <input value={triggerEvery} onChange={(event) => setTriggerEvery(event.target.value)} placeholder="15m" />
          </Field> : <Field label="Local time (HH:MM)">
            <input value={triggerAt} onChange={(event) => setTriggerAt(event.target.value)} placeholder="08:00" />
          </Field>}
        </div>}

        {triggerSourceKind === 'mail' && <div className="crew-trigger-grid">
          <Field label="Gmail query">
            <input value={triggerQuery} onChange={(event) => setTriggerQuery(event.target.value)} placeholder="from:alerts@example.com" />
          </Field>
          <Field label="Check every (minutes)">
            <input type="number" min={1} max={1440} value={triggerEveryMinutes} onChange={(event) => setTriggerEveryMinutes(event.target.value)} />
          </Field>
        </div>}

        {triggerSourceKind === 'command' && <>
          <Field label="Shell command">
            <input value={triggerCommand} onChange={(event) => setTriggerCommand(event.target.value)} placeholder='Empty stdout or JSON {"items": [...]}' />
          </Field>
          <div className="crew-trigger-grid">
            <Field label="Working folder (optional)">
              <input value={triggerCommandCwd} onChange={(event) => setTriggerCommandCwd(event.target.value)} placeholder="Default directory" />
            </Field>
            <Field label="Check every (minutes)">
              <input type="number" min={1} max={1440} value={triggerEveryMinutes} onChange={(event) => setTriggerEveryMinutes(event.target.value)} />
            </Field>
          </div>
        </>}

        {triggerSourceKind === 'mcp' && <>
          <div className="crew-trigger-grid">
            <Field label="MCP server">
              <input value={triggerMcpServer} onChange={(event) => setTriggerMcpServer(event.target.value)} placeholder="e.g. mercadolivre" />
            </Field>
            <Field label="Read-only tool name">
              <input value={triggerMcpTool} onChange={(event) => setTriggerMcpTool(event.target.value)} placeholder="e.g. list_claims" />
            </Field>
            <Field label="Check every (minutes)">
              <input type="number" min={1} max={1440} value={triggerEveryMinutes} onChange={(event) => setTriggerEveryMinutes(event.target.value)} />
            </Field>
          </div>
          <div className="crew-trigger-grid">
            <Field label="Arguments JSON (optional)">
              <input value={triggerMcpArgs} onChange={(event) => setTriggerMcpArgs(event.target.value)} placeholder='{"status":"open"}' />
            </Field>
            <Field label="Items path (optional)">
              <input value={triggerMcpItemsPath} onChange={(event) => setTriggerMcpItemsPath(event.target.value)} placeholder="e.g. data.claims" />
            </Field>
          </div>
          <div className="crew-trigger-grid">
            <Field label="Key field (optional)">
              <input value={triggerMcpKeyField} onChange={(event) => setTriggerMcpKeyField(event.target.value)} placeholder="e.g. id" />
            </Field>
            <Field label="Summary field (optional)">
              <input value={triggerMcpSummaryField} onChange={(event) => setTriggerMcpSummaryField(event.target.value)} placeholder="e.g. title" />
            </Field>
          </div>
        </>}

        {triggerSourceKind === 'webhook' && <div className="crew-trigger-grid">
          <Field label="Deduplication key path (optional)">
            <input value={triggerKeyPath} onChange={(event) => setTriggerKeyPath(event.target.value)} placeholder="e.g. data.id" />
          </Field>
          <Field label="Summary path (optional)">
            <input value={triggerSummaryPath} onChange={(event) => setTriggerSummaryPath(event.target.value)} placeholder="e.g. event" />
          </Field>
        </div>}

        <Field label="Instructions when triggered (optional)">
          <textarea value={triggerPrompt} onChange={(event) => setTriggerPrompt(event.target.value)} placeholder="Extra guidance passed to the bot alongside the trigger event payload." />
        </Field>

        <div className="crew-trigger-grid">
          <Field label="Event handling mode">
            <Select
              label="Event handling mode"
              value={triggerMode}
              onChange={(value) => setTriggerMode(value as 'per-item' | 'digest')}
              choices={[
                { value: 'per-item', label: 'Per item (one Session per event)' },
                { value: 'digest', label: 'Digest (batch events into one Session)' },
              ]}
            />
          </Field>
          <Field label="Deliver output to">
            <Select
              label="Deliver output to"
              value={triggerGateway}
              onChange={(value) => setTriggerGateway(value as 'none' | 'web' | 'telegram' | 'discord')}
              choices={[
                { value: 'none', label: 'Crew history only' },
                { value: 'web', label: 'Web chat' },
                { value: 'telegram', label: 'Telegram' },
                { value: 'discord', label: 'Discord' },
              ]}
            />
          </Field>
          {triggerGateway !== 'none' && <Field label="Target chat id">
            <input value={triggerChatId} onChange={(event) => setTriggerChatId(event.target.value)} placeholder={triggerGateway === 'web' ? 'main' : 'Chat or channel id'} />
          </Field>}
        </div>

        <Field label="Allowed tools (comma-separated, never gmail_send)">
          <input value={triggerAllow} onChange={(event) => setTriggerAllow(event.target.value)} placeholder="e.g. read_file, gmail_search" />
        </Field>

        <label className="crew-trigger-check">
          <input type="checkbox" checked={triggerSilent} onChange={(event) => setTriggerSilent(event.target.checked)} />
          <span>Allow the bot to stay silent when nothing needs attention</span>
        </label>

        {triggerTestResult && <div className={`crew-trigger-test ${triggerTestResult.ok ? '' : 'is-error'}`}>
          {triggerTestResult.ok ? <>
            <strong>Test succeeded ({triggerTestResult.events.length} {triggerTestResult.events.length === 1 ? 'event' : 'events'})</strong>
            {triggerTestResult.events.length > 0 && <ul>
              {triggerTestResult.events.map((ev) => <li key={ev.key}>{ev.summary}</li>)}
            </ul>}
          </> : <span>Test failed: {triggerTestResult.error}</span>}
        </div>}

        <div className="crew-actions-row">
          <button className="button" type="button" disabled={triggerTesting || saving} onClick={() => void testNewTrigger()}>
            <Icon name="spark" size={14} />
            <span>{triggerTesting ? 'Testing…' : 'Test source'}</span>
          </button>
          <button className="button primary" type="submit" disabled={saving || !triggerName.trim() || (triggerGateway !== 'none' && !triggerChatId.trim())}>
            <Icon name="plus" size={14} />
            <span>{saving ? 'Creating…' : 'Create trigger'}</span>
          </button>
        </div>
      </form>}

      {botTriggers.length === 0 && !creatingTrigger && <p className="routine-row-meta">No triggers yet. Add one to let {bot.name} wake up automatically on schedules, mail, commands, read-only MCP calls, or webhooks.</p>}

      {botTriggers.map((trigger) => {
        const isBusy = triggerBusyId === trigger.id
        const isExpanded = expandedTriggers.includes(trigger.id)
        const testOutcome = triggerTestsById[trigger.id]
        const errorText = trigger.state.autoPausedReason ?? trigger.state.lastError
        return <section className="crew-trigger-card" key={trigger.id}>
          <div className="crew-card-head">
            <div className="crew-card-meta-group">
              <strong>{trigger.name}</strong>
              <span className={`crew-badge ${trigger.status}`}>{trigger.status}</span>
            </div>
            <span className="routine-row-meta">{trigger.mode}</span>
          </div>
          <span className="routine-row-meta">
            {trigger.sourceLabel} · {trigger.targetLabel}{trigger.allow.length ? ` · Allowed: ${trigger.allow.join(', ')}` : ''}
          </span>
          {errorText && <p className="crew-trigger-error" role="alert">{errorText}</p>}
          {testOutcome && <div className={`crew-trigger-test ${testOutcome.ok ? '' : 'is-error'}`}>
            {testOutcome.ok ? <>
              <strong>Test succeeded ({testOutcome.events.length} {testOutcome.events.length === 1 ? 'event' : 'events'})</strong>
              {testOutcome.events.length > 0 && <ul>
                {testOutcome.events.map((ev) => <li key={ev.key}>{ev.summary}</li>)}
              </ul>}
            </> : <span>Test failed: {testOutcome.error}</span>}
          </div>}
          <div className="crew-trigger-actions">
            <button
              className="button"
              type="button"
              disabled={isBusy}
              onClick={() => void controlBotTrigger(trigger.id, trigger.enabled ? 'pause' : 'resume')}
            >
              <Icon name={trigger.enabled ? 'pause' : 'play'} size={14} />
              <span>{trigger.enabled ? 'Pause' : 'Resume'}</span>
            </button>
            <button className="button" type="button" disabled={isBusy} onClick={() => void testExistingTrigger(trigger.id)}>
              <Icon name="spark" size={14} />
              <span>Test</span>
            </button>
            <button className="button" type="button" disabled={isBusy || trigger.status === 'running'} onClick={() => void fireBotTrigger(trigger.id)}>
              <Icon name="play" size={14} />
              <span>Run now</span>
            </button>
            {trigger.source.kind === 'webhook' && <button className="button" type="button" disabled={isBusy} onClick={() => void rotateBotTriggerSecret(trigger)}>
              <Icon name="key" size={14} />
              <span>Rotate secret</span>
            </button>}
            <button className="button" type="button" onClick={() => toggleTriggerRuns(trigger.id)}>
              <Icon name="history" size={14} />
              <span>{isExpanded ? `Hide runs (${trigger.runs.length})` : `Runs (${trigger.runs.length})`}</span>
            </button>
            <button className="button danger" type="button" disabled={isBusy || trigger.status === 'running'} onClick={() => void removeBotTrigger(trigger)}>
              <Icon name="trash" size={14} />
              <span>Remove</span>
            </button>
          </div>
          {isExpanded && <div className="crew-trigger-runs">
            {trigger.runs.length === 0 ? <span className="routine-row-meta">No trigger runs yet.</span> : [...trigger.runs].reverse().slice(0, 10).map((run) => {
              const timing = formatTiming(run.startedAt, run.finishedAt)
              const showTranscript = Boolean(run.sessionId && openTriggerRun === run.sessionId)
              return <div className="crew-trigger-run-row" key={run.id}>
                <div className="crew-card-head">
                  <div className="crew-card-meta-group">
                    <span className={`crew-badge ${run.result}`}>{run.result}</span>
                    <strong>{run.eventSummary}</strong>
                  </div>
                  {run.sessionId && <button className="button" type="button" onClick={() => setOpenTriggerRun(openTriggerRun === run.sessionId ? null : run.sessionId!)}>
                    {showTranscript ? 'Hide run' : 'Open run'}
                  </button>}
                </div>
                {timing && <span className="routine-row-meta">{timing}{run.eventCount && run.eventCount > 1 ? ` · ${run.eventCount} events` : ''}</span>}
                {run.report && (!showTranscript || (transcript !== null && transcript.length === 0)) && <Markdown text={run.report} />}
                {run.failure && <p className="crew-trigger-error" role="alert">{run.failure}</p>}
                {run.deliveryError && <p className="crew-trigger-error" role="alert">Could not deliver: {run.deliveryError}</p>}
                {showTranscript && (runError
                  ? <p role="alert">{runError}</p>
                  : transcript === null
                    ? <p className="routine-row-meta">Reading run…</p>
                    : transcript.length === 0
                      ? <p className="routine-row-meta">No transcript stored for this run.</p>
                      : <MessageList messages={transcript} thinking="collapsed" />)}
              </div>
            })}
          </div>}
        </section>
      })}

      <h3 className="crew-section-title">Assignments</h3>
      {bot.assignments.length === 0 && <p className="routine-row-meta">No missions yet. Mention @{bot.handle ?? bot.name.toLowerCase()} in a Session or click Chat with bot above.</p>}
      {[...bot.assignments].reverse().map((assignment) => {
        const timing = formatTiming(assignment.startedAt, assignment.finishedAt)
        return <section className="crew-history" key={assignment.id}>
          <div className="routine-row-main">
            <div className="crew-card-head">
              <strong>{assignment.mission}</strong>
              <span className={`crew-badge ${assignment.state}`}>{assignment.state}</span>
            </div>
            <span className="routine-row-meta">{assignment.provider ? `${assignment.provider} · ` : ''}{assignment.model}{timing ? ` · ${timing}` : ''}</span>
            {assignment.guidance?.map((item) => <p className="crew-guidance-pill" key={item.id}>{item.text} · {item.appliedAt ? 'Applied' : assignment.state === 'running' ? 'Queued' : 'Not applied'}</p>)}
            {assignment.report && <Markdown text={assignment.report} />}
          </div>
        </section>
      })}
    </div></div> : <>
    {bots.length === 0 ? <div className="crew-empty-card">
      <h3>No bots yet</h3>
      <p>Create a bot with permanent instructions to chat with it or mention it with @, or ask Milo to delegate a task.</p>
      <div className="crew-actions-row">
        <button className="button primary" type="button" onClick={openCreate}><Icon name="plus" size={15} /> New bot</button>
      </div>
    </div> : <div className="crew-toolbar">
      <div className="routine-search crew-search">
        <Icon name="search" size={14} className="routine-search-icon" />
        <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Filter bots…" aria-label="Filter bots" />
        {query && <button className="routine-search-clear" type="button" aria-label="Clear filter" onClick={() => setQuery('')}><Icon name="x" size={13} /></button>}
      </div>
      <button className="button primary" type="button" onClick={openCreate}><Icon name="plus" size={15} /> New bot</button>
    </div>}
    {needle && activeBots.length === 0 && archivedBots.length === 0 && <p className="crew-no-match">No bots match “{query.trim()}”.</p>}
    {activeBots.length > 0 && <>
      <h3 className="crew-section-title">Bots <span className="crew-count">{activeBots.length}</span></h3>
      <div className="crew-grid">{activeBots.map(renderBotCard)}</div>
    </>}
    {archivedBots.length > 0 && <div className="crew-archived-section">
      <button
        className="crew-archived-toggle"
        type="button"
        aria-expanded={showArchived}
        onClick={() => setShowArchived((current) => !current)}
      >
        <Icon name="chevron" size={14} />
        <span>Archived task bots ({archivedBots.length})</span>
      </button>
      {showArchived && <div className="crew-grid">{archivedBots.map(renderBotCard)}</div>}
    </div>}</>}
  </Panel>
  {creating && <NewBotDrawer
    name={newName}
    handle={newHandle}
    instructions={newInstructions}
    avatar={newAvatar}
    saving={saving}
    error={error}
    onNameChange={setNewName}
    onHandleChange={setNewHandle}
    onInstructionsChange={setNewInstructions}
    onShuffleAvatar={() => setNewAvatar((current) => shuffleBotAvatar(current))}
    onDismissError={() => setError(null)}
    onClose={() => setCreating(false)}
    onSubmit={() => void createBot()}
  />}
  </div>
}

function NewBotDrawer({
  name,
  handle,
  instructions,
  avatar,
  saving,
  error,
  onNameChange,
  onHandleChange,
  onInstructionsChange,
  onShuffleAvatar,
  onDismissError,
  onClose,
  onSubmit,
}: {
  name: string
  handle: string
  instructions: string
  avatar: CrewAvatar
  saving: boolean
  error: string | null
  onNameChange: (value: string) => void
  onHandleChange: (value: string) => void
  onInstructionsChange: (value: string) => void
  onShuffleAvatar: () => void
  onDismissError: () => void
  onClose: () => void
  onSubmit: () => void
}) {
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const drawerRef = useRef<HTMLDivElement>(null)
  const nameRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const previous = document.activeElement
    nameRef.current?.focus()
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        closeRef.current()
        return
      }
      if (event.key === 'Tab' && drawerRef.current) {
        const focusable = Array.from(
          drawerRef.current.querySelectorAll<HTMLElement>(
            'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
          ),
        )
        if (focusable.length === 0) return
        const first = focusable[0]
        const last = focusable[focusable.length - 1]
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault()
          last.focus()
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault()
          first.focus()
        }
      }
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus()
    }
  }, [])

  const trimmedName = name.trim()
  const normalizedHandle = normalizeBotHandle(handle)
  const previewHandle = normalizedHandle || (trimmedName ? slugifyBotHandle(trimmedName) : 'bot')

  return <div className="routine-drawer-layer" role="dialog" aria-modal="true" aria-label="New bot">
    <button className="routine-drawer-scrim" type="button" aria-label="Close new bot" onClick={onClose} />
    <div ref={drawerRef} className="routine-drawer">
      <Panel head={<PageHeader
        back={<button className="settings-back" type="button" onClick={onClose}><Icon name="x" /><span>Close</span></button>}
        title="New bot"
        description="Give your teammate a name, @handle, and permanent instructions."
      />}>
        <form className="crew-new-form" onSubmit={(event) => { event.preventDefault(); onSubmit() }}>
          {error && <div className="panel-state" role="alert">{error}<button className="button" type="button" onClick={onDismissError}>Dismiss</button></div>}
          <div className="crew-new-preview">
            <span className="crew-bot-stage" style={{ '--bot-tone': botToneOf(avatar) } as CSSProperties}>
              <BotAvatar avatar={avatar} size={62} animated />
            </span>
            <div className="crew-new-preview-copy">
              <strong className={trimmedName ? '' : 'is-placeholder'}>{trimmedName || 'New teammate'}</strong>
              <span className="crew-handle">@{previewHandle}</span>
            </div>
            <button className="button crew-shuffle-button" type="button" onClick={onShuffleAvatar} aria-label="Shuffle avatar">
              <Icon name="shuffle" size={15} />
              <span>Shuffle</span>
            </button>
          </div>
          <div className="crew-profile-card crew-new-identity">
            <Field label="Display name">
              <input ref={nameRef} value={name} onChange={(event) => onNameChange(event.target.value)} placeholder="e.g. Scout" />
            </Field>
            <Field label="Mention handle">
              <div className="crew-handle-input">
                <span className="crew-handle-prefix" aria-hidden="true">@</span>
                <input value={handle} onChange={(event) => onHandleChange(event.target.value)} placeholder="optional" />
              </div>
            </Field>
          </div>
          <div className="crew-new-instructions">
            <Field label="Permanent instructions">
              <textarea
                rows={4}
                value={instructions}
                onChange={(event) => onInstructionsChange(event.target.value)}
                placeholder="Role, perspective, tone, or rules to follow in every Session…"
              />
            </Field>
            {!instructions.trim() && <div className="crew-starter-list">
              {BOT_ROLE_STARTERS.map((starter) => <button
                key={starter.name}
                type="button"
                className="crew-starter-card"
                onClick={() => {
                  if (!trimmedName) onNameChange(starter.name)
                  onInstructionsChange(starter.instructions)
                }}
              >
                <span className="crew-starter-icon"><Icon name={starter.icon} size={15} /></span>
                <span className="crew-starter-copy">
                  <strong>{starter.name}</strong>
                  <span>{starter.summary}</span>
                </span>
              </button>)}
            </div>}
          </div>
          <div className="crew-actions-row">
            <button className="button primary" type="submit" disabled={saving || !trimmedName}>
              <Icon name="plus" size={15} />
              <span>{saving ? 'Creating…' : 'Create bot'}</span>
            </button>
            <button className="button" type="button" onClick={onClose}>Cancel</button>
          </div>
        </form>
      </Panel>
    </div>
  </div>
}
