import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { PermissionRequest, SendTarget, ThinkingDisplay, TranscriptMessage } from '@protocol'
import { PROJECT_ICONS, isProjectIcon, type ProjectIcon } from '../../../src/core/project-icons.ts'
import type { RoutineTarget, RoutineWhen } from '../../../src/core/routines.js'
import { api } from '../lib/api.js'
import type { ConnectionState } from '../lib/connection.js'
import { message } from '../lib/format.js'
import { formatIn, formatWhen } from '../../../src/core/time.js'
import { usePhone } from '../lib/phone.js'
import { Field } from '../ui/Form.js'
import { ConnectionChip } from '../ui/ConnectionChip.js'
import { confirm } from '../ui/Confirm.js'
import { Icon, type IconName } from '../ui/Icons.js'
import { Notice, useAutoDismiss } from '../ui/Notice.js'
import { PageHeader } from '../ui/PageHeader.js'
import { Select } from '../ui/Select.js'
import { SkeletonList } from '../ui/Skeleton.js'
import { Panel, SplitWorkspace } from '../ui/Workspace.js'
import { projectMark } from '../work/marks.js'
import { MessageList } from '../chat/MessageList.js'
import type { ChatMessage } from '../chat/message.js'
import { Permissions } from '../chat/Permissions.js'
import { BotAvatar, botAvatarOf } from '../crew/BotAvatar.js'

export type RoutineSummary = {
  id: string
  name?: string
  icon?: ProjectIcon
  prompt: string
  when: RoutineWhen
  target: RoutineTarget
  whenLabel: string
  targetLabel: string
  nextRunAt: number | null
  enabled: boolean
  /** Whether its own ceiling stopped it, which is not the person pausing it. */
  finished: boolean
  allow?: string[]
  silent?: boolean
  limit?: number
  /** What a run that had nothing to report does, in the daemon's words; null when every run speaks. */
  silentLabel: string | null
  lastRunAt?: number
  lastResult?: 'ok' | 'error'
}

function routineMark(icon: string | undefined): IconName {
  return isProjectIcon(icon) ? projectMark(icon) : 'repeat'
}

type RoutineStatusFilter = 'all' | 'active' | 'paused'

function filterRoutines(routines: RoutineSummary[], query: string, status: RoutineStatusFilter): RoutineSummary[] {
  const needle = query.trim().toLowerCase()
  return routines.filter((routine) => {
    if (status === 'active' && (!routine.enabled || routine.finished)) return false
    if (status === 'paused' && routine.enabled && !routine.finished) return false
    if (!needle) return true
    return (
      (routine.name?.toLowerCase().includes(needle) ?? false)
      || routine.prompt.toLowerCase().includes(needle)
      || routine.whenLabel.toLowerCase().includes(needle)
      || routine.targetLabel.toLowerCase().includes(needle)
    )
  })
}

/** What the row's own state cell is labelled: a word is a status, a time is a run. */
function stateLabel(routine: RoutineSummary): string {
  if (routine.finished) return 'Status'
  return routine.lastRunAt ? 'Last run' : routine.enabled ? 'Next run' : 'Status'
}

/**
 * How a routine reads as a state: a failure first, then the two words that mean not
 * running — finished, which its own ceiling did, and paused, which the person did —
 * and otherwise the time of its last or next run.
 */
function stateWord(routine: RoutineSummary): string {
  if (routine.lastResult === 'error') return 'Failed'
  if (routine.finished) return 'Finished'
  if (!routine.enabled) return 'Paused'
  if (routine.lastRunAt) return formatWhen(routine.lastRunAt)
  return routine.nextRunAt ? formatIn(routine.nextRunAt) : 'Enabled'
}

/** A run of a routine, as the history lists it. */
type RunEntry = { id: string; at: number }

/** How many runs a page of the history holds; the rest arrive as the list scrolls. */
const RUN_PAGE = 20
const RECENT_OUTPUTS = { phone: 4, web: 8 }

/** One run as the front page's timeline lists it, across every routine. */
type FeedEntry = { id: string; runId: string; routine: string; icon?: ProjectIcon; at: number; answer: string }

/**
 * The chat this screen makes routines through. The app owns the socket, so the
 * turn runs in the conversation the browser is already in and this screen draws
 * it: the field is a way to say what you want, not a form to fill.
 */
export interface RoutinesChat {
  messages: ChatMessage[]
  thinking: ThinkingDisplay
  busy: boolean
  connection: ConnectionState
  /** Bumped when a turn ends, so the list is re-read from disk. */
  turnEnds: number
  pendingPermission: { id: string; request: PermissionRequest; expiresAt: number } | null
  send(text: string, target?: SendTarget): void
  decide(action: 'allow' | 'always' | 'deny'): void
}

const GATEWAYS = [
  ['web', 'This web chat'],
  ['telegram', 'Telegram'],
  ['discord', 'Discord'],
  ['none', 'Routines screen only'],
] as const

/** Starter schedules offered on the empty state and above a blank creation prompt. */
const ROUTINE_STARTERS: ReadonlyArray<{ icon: IconName; title: string; detail: string; prompt: string }> = [
  {
    icon: 'mail',
    title: 'Morning inbox brief',
    detail: 'Summarize unread mail every weekday morning',
    prompt: 'Every weekday at 8am, check my inbox and summarize anything that needs a reply.',
  },
  {
    icon: 'branch',
    title: 'Daily repo digest',
    detail: 'Check what changed in the repository each evening',
    prompt: 'Every weekday at 6pm, look at the repo and summarize what moved today.',
  },
  {
    icon: 'list-check',
    title: 'Weekly open tasks',
    detail: 'Review open task lists every Monday morning',
    prompt: 'Every Monday at 9am, go through my task lists and shape a plan for the week.',
  },
]

/**
 * The routines surface: the list, one routine's own page — what it does, whether
 * it is on, and the runs it has produced — or the one field that makes a new one,
 * because turning a sentence into a schedule is the model's job, not the
 * person's. It lives here rather than in Settings because a routine is a thing
 * you use, not a setting you configure.
 */
export type RoutinesRoute = { routineId: string | null; runId: string | null }

export function Routines({
  chatId,
  chat,
  tick,
  route: controlledRoute,
  onRoute,
}: {
  chatId: string
  chat: RoutinesChat
  tick: number
  route?: RoutinesRoute
  onRoute?: (next: RoutinesRoute) => void
}) {
  const [routines, setRoutines] = useState<RoutineSummary[] | null>(null)
  const [feed, setFeed] = useState<FeedEntry[]>([])
  const [localRoute, setLocalRoute] = useState<RoutinesRoute>({ routineId: null, runId: null })
  const route = controlledRoute ?? localRoute
  const routineId = route.routineId
  const openedRun = route.runId
  const setRoute = useCallback(
    (next: RoutinesRoute) => {
      if (onRoute) onRoute(next)
      else setLocalRoute(next)
    },
    [onRoute],
  )
  const [composing, setComposing] = useState(false)
  const [initialAsk, setInitialAsk] = useState('')
  const [query, setQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<RoutineStatusFilter>('all')
  const [notice, setNotice] = useState<Notice | null>(null)
  useAutoDismiss(notice, setNotice)
  const phone = usePhone()

  /** Bumped per read, so a slower earlier answer cannot overwrite a newer one. */
  const loadSeq = useRef(0)
  const refresh = useCallback(async (): Promise<void> => {
    const mine = ++loadSeq.current
    try {
      const next = await api<RoutineSummary[]>('routines')
      if (mine !== loadSeq.current) return
      setRoutines(next)
    } catch (error) {
      if (mine !== loadSeq.current) return
      setNotice({ text: message(error), error: true })
    }
  }, [])

  useEffect(() => { void refresh() }, [refresh])

  // What the routines said last, as one list: the front page's answer to "what
  // have they been up to", re-read whenever one of them runs.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the tick is the trigger, not a value read here
  useEffect(() => {
    let live = true
    void api<FeedEntry[]>('routine-feed')
      .then((entries) => { if (live) setFeed(entries) })
      .catch((error) => { if (live) setNotice({ text: message(error), error: true }) })
    return () => { live = false }
  }, [tick, routines])

  /** Fire one now and open its run so the person can follow it live. */
  const runNow = useCallback(async (id: string): Promise<void> => {
    try {
      const result = await api<{ runId?: string }>('routine-run', { id, async: true })
      setComposing(false)
      setRoute({ routineId: id, runId: result.runId ?? null })
      await refresh()
    } catch (error) { setNotice({ text: message(error), error: true }) }
  }, [refresh, setRoute])

  /** Pause or resume one, straight from the list. */
  const toggle = useCallback(async (id: string, enabled: boolean): Promise<void> => {
    try {
      await api('routine-enable', { id, enabled })
      await refresh()
    } catch (error) { setNotice({ text: message(error), error: true }) }
  }, [refresh])
  // biome-ignore lint/correctness/useExhaustiveDependencies: the counter is the trigger, not a value read here — the turn it counts may have just made a routine
  useEffect(() => { void refresh() }, [chat.turnEnds, refresh])
  // biome-ignore lint/correctness/useExhaustiveDependencies: the tick is the trigger, not a value read here — the server said a routine ran
  useEffect(() => { void refresh() }, [tick, refresh])

  /** A routine that is gone leaves the page, rather than being drawn without one. */
  useEffect(() => {
    if (routines === null || routineId === null) return
    if (!routines.some((routine) => routine.id === routineId)) setRoute({ routineId: null, runId: null })
  }, [routines, routineId, setRoute])

  /** Back to the list, from a routine's page or from the field that makes one. */
  function close(): void {
    setComposing(false)
    setInitialAsk('')
    setRoute({ routineId: null, runId: null })
  }

  function openCompose(seed = ''): void {
    setNotice(null)
    setInitialAsk(seed)
    setComposing(true)
  }

  const enabled = routines?.filter((entry) => entry.enabled).length ?? 0
  const selected = routines?.find((entry) => entry.id === routineId)
  const hasPaused = routines?.some((entry) => !entry.enabled || entry.finished) ?? false
  const visibleRoutines = useMemo(
    () => (routines ? filterRoutines(routines, query, hasPaused ? statusFilter : 'all') : null),
    [routines, query, hasPaused, statusFilter],
  )
  const filteredOut = (routines?.length ?? 0) > 0 && (visibleRoutines?.length ?? 0) === 0
  const clearFilter = useCallback(() => {
    setQuery('')
    setStatusFilter('all')
  }, [])

  // On a phone, or before there are routines to split beside a detail pane, the
  // screen is a single column that pushes one level in.
  if (phone || routines === null || (routines.length === 0 && !composing)) {
    if (selected) return <RoutineDetail
      key={selected.id}
      routine={selected}
      chatId={chatId}
      chat={chat}
      tick={tick}
      initialRun={openedRun ?? undefined}
      onBack={close}
      onChanged={() => void refresh()}
    />
    return <RoutineList
      routines={visibleRoutines}
      totalCount={routines?.length ?? 0}
      hasPaused={hasPaused}
      query={query}
      statusFilter={statusFilter}
      onQueryChange={setQuery}
      onStatusFilterChange={setStatusFilter}
      onClearFilter={clearFilter}
      feed={feed}
      notice={notice}
      onDismiss={() => setNotice(null)}
      onSelect={(id) => setRoute({ routineId: id, runId: null })}
      onOpen={(id, runId) => setRoute({ routineId: id, runId })}
      onCompose={openCompose}
      onRetry={() => { setNotice(null); void refresh() }}
      onRun={runNow}
      onToggle={toggle}
      feedLimit={phone ? RECENT_OUTPUTS.phone : RECENT_OUTPUTS.web}
      drawer={composing ? <NewRoutine key={initialAsk} chatId={chatId} chat={chat} initialAsk={initialAsk} onBack={close} /> : null}
    />
  }

  // On a wide screen with routines, the list stays on the left and the detail —
  // the selected routine, the creation prompt, or the recent runs feed — sits
  // beside it. When no run history exists yet and nothing is picked, the first
  // routine opens automatically so the detail pane never sits empty.
  const activeRoutine = !composing ? (selected ?? (feed.length === 0 ? routines[0] : undefined)) : undefined

  const rail = <>
    <PageHeader
      title="Routines"
      description="Scheduled work, with each run kept here to read back."
      action={<button className="button primary" type="button" onClick={() => openCompose()}><Icon name="plus" size={15} /> New</button>}
    />
    {routines.length > 0 && <div className="workspace-rail-meta">
      <div className="panel-count"><strong>{enabled}</strong><span>active</span><span className="panel-count-divider" /><strong>{routines.length}</strong><span>total</span></div>
      {feed.length > 0 && (activeRoutine !== undefined || composing) && <button className="workspace-rail-link" type="button" onClick={close}>Recent outputs</button>}
    </div>}
    {routines.length >= 3 && <RoutineFilterBar
      query={query}
      status={statusFilter}
      hasPaused={hasPaused}
      onQueryChange={setQuery}
      onStatusChange={setStatusFilter}
    />}
    {filteredOut && <div className="routine-filter-empty">
      <p>No routines match this filter.</p>
      <button className="button" type="button" onClick={clearFilter}>Clear filter</button>
    </div>}
    {visibleRoutines?.some((routine) => !routine.finished) && <>
      <h3 className="routine-group-title">Your routines</h3>
      <RoutineCards
        routines={visibleRoutines.filter((routine) => !routine.finished)}
        activeId={activeRoutine?.id ?? null}
        onSelect={(id) => {
          setComposing(false)
          setRoute({ routineId: id, runId: null })
        }}
        onRun={runNow}
        onToggle={toggle}
      />
    </>}
    {visibleRoutines?.some((routine) => routine.finished) && <section className="routine-finished" aria-labelledby="routine-finished-title">
      <h3 id="routine-finished-title" className="routine-group-title">Finished</h3>
      <RoutineCards routines={visibleRoutines.filter((routine) => routine.finished)} activeId={activeRoutine?.id ?? null} onSelect={(id) => { setComposing(false); setRoute({ routineId: id, runId: null }) }} onRun={runNow} onToggle={toggle} />
    </section>}
  </>

  return <>
  <SplitWorkspace label="Routines" rail={rail}>
    <Notice notice={notice} onDismiss={() => setNotice(null)} />
    {activeRoutine ? <RoutineDetail
      key={activeRoutine.id}
      routine={activeRoutine}
      chatId={chatId}
      chat={chat}
      tick={tick}
      initialRun={openedRun ?? undefined}
      onChanged={() => void refresh()}
      inSplit
    /> : <RoutineFeedSection
      feed={feed}
      onOpen={(id, runId) => { setComposing(false); setRoute({ routineId: id, runId }) }}
      inSplit
      limit={RECENT_OUTPUTS.web}
    />}
  </SplitWorkspace>
  {composing && <NewRoutine key={initialAsk} chatId={chatId} chat={chat} initialAsk={initialAsk} onBack={close} inSplit />}
  </>
}

function RoutineFilterBar({
  query,
  status,
  hasPaused,
  onQueryChange,
  onStatusChange,
}: {
  query: string
  status: RoutineStatusFilter
  hasPaused: boolean
  onQueryChange(next: string): void
  onStatusChange(next: RoutineStatusFilter): void
}) {
  return <div className="routine-filter-bar">
    <div className="routine-search">
      <Icon name="search" size={14} className="routine-search-icon" />
      <input
        type="search"
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        placeholder="Filter routines…"
        aria-label="Filter routines"
      />
      {query && <button className="routine-search-clear" type="button" aria-label="Clear filter" onClick={() => onQueryChange('')}><Icon name="x" size={13} /></button>}
    </div>
    {hasPaused && <fieldset className="routine-filter-pills" aria-label="Filter by status">
      {(['all', 'active', 'paused'] as const).map((choice) => <button
        key={choice}
        type="button"
        className={`routine-filter-pill${status === choice ? ' active' : ''}`}
        aria-pressed={status === choice}
        onClick={() => onStatusChange(choice)}
      >
        {choice === 'all' ? 'All' : choice === 'active' ? 'Active' : 'Paused'}
      </button>)}
    </fieldset>}
  </div>
}

function RoutineCards({
  routines,
  activeId,
  onSelect,
  onRun,
  onToggle,
}: {
  routines: RoutineSummary[]
  activeId: string | null
  onSelect(id: string): void
  onRun(id: string): void
  onToggle(id: string, enabled: boolean): void
}) {
  return <div className="routine-list">
    {routines.map((routine) => <div className={`routine-row${routine.id === activeId ? ' active' : ''}`} key={routine.id}>
      <span className={`routine-row-mark${routine.enabled ? '' : ' paused'}${routine.lastResult === 'error' ? ' failed' : ''}`} aria-hidden="true">
        <Icon name={routineMark(routine.icon)} size={16} />
        <span className={`routine-state-mark ${routine.finished ? 'finished' : routine.enabled ? 'enabled' : 'paused'}`} />
      </span>
      <button type="button" className="routine-row-open" aria-current={routine.id === activeId ? 'true' : undefined} onClick={() => onSelect(routine.id)}>
        <span className="routine-row-main">
          <span className="routine-row-name">{routine.name ?? routine.prompt}</span>
          <span className="routine-row-meta">{routine.whenLabel}<span className="routine-meta-separator">·</span>{routine.targetLabel}</span>
        </span>
        <span className="routine-row-next">
          <span className="routine-row-next-label">{stateLabel(routine)}</span>
          <span className={`routine-row-state${routine.lastResult === 'error' ? ' failed' : ''}`}>
            {stateWord(routine)}
          </span>
        </span>
      </button>
      <span className="routine-row-actions">
        <button className="routine-row-action" type="button" title="Run now" aria-label={`Run ${routine.name ?? routine.prompt} now`} onClick={() => onRun(routine.id)}><Icon name="play" size={13} /></button>
        <button className="routine-row-action" type="button" title={routine.enabled ? 'Pause' : 'Resume'} aria-label={routine.enabled ? `Pause ${routine.name ?? routine.prompt}` : `Resume ${routine.name ?? routine.prompt}`} onClick={() => onToggle(routine.id, !routine.enabled)}><Icon name={routine.enabled ? 'pause' : 'play'} size={13} /></button>
      </span>
      <Icon className="routine-row-chevron" name="chevron" size={16} />
    </div>)}
  </div>
}

function RoutineFeedSection({
  feed,
  onOpen,
  inSplit,
  limit,
}: {
  feed: FeedEntry[]
  onOpen(id: string, runId: string): void
  inSplit?: boolean
  limit: number
}) {
  const [showAll, setShowAll] = useState(false)
  const visibleFeed = showAll ? feed : feed.slice(0, limit)
  const list = <div className="routine-feed-list">
    {visibleFeed.map((entry) => <button className="routine-feed-row" key={entry.runId} type="button" onClick={() => onOpen(entry.id, entry.runId)}>
      <span className="routine-feed-head"><span className="routine-feed-title"><Icon name={routineMark(entry.icon)} size={14} /><strong>{entry.routine}</strong></span><span className="routine-feed-when">{formatWhen(entry.at, 'absolute')}</span></span>
      <span className="routine-feed-text">{entry.answer || 'No words — the run sent a file.'}</span>
    </button>)}
    {feed.length > limit && <button className="button routine-feed-more" type="button" onClick={() => setShowAll((value) => !value)}>{showAll ? 'Show fewer' : `Show all ${feed.length}`}</button>}
  </div>
  if (inSplit) {
    return <Panel
      inSplit
      head={<PageHeader
        title="Recent outputs"
        description="The latest runs across every routine, newest first."
      />}
    >
      {list}
    </Panel>
  }
  return <section className="routine-feed" aria-labelledby="routine-feed-title">
    <div className="routine-section-head">
      <div><h3 id="routine-feed-title">Recent outputs</h3><p className="routine-section-subtitle">The latest runs across every routine, newest first.</p></div>
    </div>
    {list}
  </section>
}

function RoutineList({
  routines,
  totalCount,
  hasPaused,
  query,
  statusFilter,
  onQueryChange,
  onStatusFilterChange,
  onClearFilter,
  feed,
  notice,
  onDismiss,
  onSelect,
  onOpen,
  onCompose,
  onRetry,
  onRun,
  onToggle,
  feedLimit,
  drawer,
}: {
  /** Null until the list has been read once: "none" and "not yet" are not the same. */
  routines: RoutineSummary[] | null
  totalCount: number
  hasPaused: boolean
  query: string
  statusFilter: RoutineStatusFilter
  onQueryChange(next: string): void
  onStatusFilterChange(next: RoutineStatusFilter): void
  onClearFilter(): void
  feed: FeedEntry[]
  notice: Notice | null
  onDismiss(): void
  onSelect(id: string): void
  /** Open one routine on one of its runs, which is what a timeline row points at. */
  onOpen(id: string, runId: string): void
  onCompose(seed?: string): void
  onRetry(): void
  onRun(id: string): void
  onToggle(id: string, enabled: boolean): void
  feedLimit: number
  drawer: ReactNode
}) {
  const enabled = routines?.filter((routine) => routine.enabled).length ?? 0
  return <>
  <Panel
    notice={notice}
    onDismiss={onDismiss}
    head={<PageHeader
      title="Routines"
      description="Scheduled work, with each run kept here to read back."
      action={totalCount > 0 ? <>
        <div className="panel-count"><strong>{enabled}</strong><span>active</span><span className="panel-count-divider" /><strong>{totalCount}</strong><span>total</span></div>
        <button className="button primary" type="button" onClick={() => onCompose()}><Icon name="plus" size={15} /> New routine</button>
      </> : undefined}
    />}
  >
    {routines === null ? notice?.error
      ? <div className="panel-state"><p>Could not read routines.</p><button className="button" type="button" onClick={onRetry}>Try again</button></div>
      : <SkeletonList rows={4} label="Reading routines…" />
      : totalCount === 0 ? <div className="panel-empty">
        <span className="panel-empty-mark"><Icon name="repeat" size={22} /></span>
        <h3>No routines yet</h3>
        <p className="panel-empty-copy">Describe a recurring task in plain words — Milo sets the schedule and keeps each run here.</p>
        <button className="button primary" type="button" onClick={() => onCompose()}><Icon name="plus" size={15} /> New routine</button>
        <div className="suggestion-grid empty-starters">
          {ROUTINE_STARTERS.map((starter) => <button
            key={starter.title}
            type="button"
            className="suggestion"
            title={starter.detail}
            onClick={() => onCompose(starter.prompt)}
          >
            <Icon name={starter.icon} size={16} />
            <span>{starter.title}</span>
          </button>)}
        </div>
      </div>
      : <>
        {totalCount >= 3 && <RoutineFilterBar
          query={query}
          status={statusFilter}
          hasPaused={hasPaused}
          onQueryChange={onQueryChange}
          onStatusChange={onStatusFilterChange}
        />}
        {routines.length === 0 ? <div className="routine-filter-empty">
          <p>No routines match this filter.</p>
          <button className="button" type="button" onClick={onClearFilter}>Clear filter</button>
        </div> : <>
          {routines.some((routine) => !routine.finished) && <>
            <h3 className="routine-group-title">Your routines</h3>
            <RoutineCards routines={routines.filter((routine) => !routine.finished)} activeId={null} onSelect={onSelect} onRun={onRun} onToggle={onToggle} />
          </>}
          {routines.some((routine) => routine.finished) && <section className="routine-finished" aria-labelledby="routine-finished-title">
            <h3 id="routine-finished-title" className="routine-group-title">Finished</h3>
            <RoutineCards routines={routines.filter((routine) => routine.finished)} activeId={null} onSelect={onSelect} onRun={onRun} onToggle={onToggle} />
          </section>}
        </>}
      </>}
    {feed.length > 0 && <RoutineFeedSection feed={feed} onOpen={onOpen} limit={feedLimit} />}
  </Panel>
  {drawer}
  </>
}

function RoutineDetail({
  routine,
  chatId,
  chat,
  tick,
  initialRun,
  onBack,
  onChanged,
  inSplit,
}: {
  routine: RoutineSummary
  chatId: string
  chat: RoutinesChat
  tick: number
  /** A run to open on arrival, when the front page's timeline named one. */
  initialRun?: string
  onBack?(): void
  onChanged(): void
  inSplit?: boolean
}) {
  const [runs, setRuns] = useState<RunEntry[] | null>(null)
  const [total, setTotal] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)
  const sentinelRef = useRef<HTMLSpanElement>(null)
  /** Whether a page is in flight, so the observer cannot ask for the same one twice. */
  const loadingMore = useRef(false)
  const [openRun, setOpenRun] = useState<string | null>(initialRun ?? null)
  const [run, setRun] = useState<ChatMessage[] | null>(null)
  const [runRunning, setRunRunning] = useState(false)
  const [runError, setRunError] = useState<string | null>(null)
  const [runsError, setRunsError] = useState<string | null>(null)
  const [working, setWorking] = useState(false)
  const [editing, setEditing] = useState(false)
  const [iconMenuOpen, setIconMenuOpen] = useState(false)
  const iconMenuRef = useRef<HTMLDivElement>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  useAutoDismiss(notice, setNotice)

  useEffect(() => {
    if (!iconMenuOpen) return
    const onPointer = (event: MouseEvent): void => {
      if (!iconMenuRef.current?.contains(event.target as Node)) setIconMenuOpen(false)
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setIconMenuOpen(false)
    }
    document.addEventListener('mousedown', onPointer)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onPointer)
      document.removeEventListener('keydown', onKey)
    }
  }, [iconMenuOpen])

  async function pickIcon(icon: ProjectIcon | ''): Promise<void> {
    setIconMenuOpen(false)
    try {
      await api('routine-icon', { id: routine.id, icon })
      onChanged()
    } catch (error) {
      setNotice({ text: message(error), error: true })
    }
  }

  const loadRuns = useCallback(async (): Promise<void> => {
    setRunsError(null)
    const history = await api<{ runs: RunEntry[]; total: number }>('routine-runs', { id: routine.id, limit: RUN_PAGE })
    setRuns(history.runs)
    setTotal(history.total)
    setOpenRun((current) => current ?? history.runs[0]?.id ?? null)
  }, [routine.id])

  // biome-ignore lint/correctness/useExhaustiveDependencies: the tick is the trigger, not a value read here — the server said a routine ran
  useEffect(() => {
    void loadRuns().catch((error) => setRunsError(message(error)))
  }, [loadRuns, tick])

  /** The next page, asked for as the list's end comes into view. */
  const loadMoreRuns = useCallback(async (): Promise<void> => {
    const loaded = runs?.length ?? 0
    if (loadingMore.current || loaded === 0 || loaded >= total) return
    loadingMore.current = true
    try {
      const page = await api<{ runs: RunEntry[]; total: number }>('routine-runs', { id: routine.id, offset: loaded, limit: RUN_PAGE })
      setRuns((current) => [...(current ?? []), ...page.runs])
      setTotal(page.total)
    } catch {
      // A page that failed is asked for again on the next scroll rather than said
      // twice: the list already carries whatever it did load.
    } finally {
      loadingMore.current = false
    }
  }, [routine.id, runs?.length, total])

  useEffect(() => {
    const list = listRef.current
    const sentinel = sentinelRef.current
    if (!list || !sentinel || runs === null || runs.length >= total) return
    const observer = new IntersectionObserver(
      (entries) => { if (entries.some((entry) => entry.isIntersecting)) void loadMoreRuns() },
      { root: list },
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [runs, total, loadMoreRuns])

  async function retryRuns(): Promise<void> {
    try { await loadRuns() }
    catch (error) { setRunsError(message(error)) }
  }

  useEffect(() => {
    if (initialRun) setOpenRun(initialRun)
  }, [initialRun])

  const onRunFinishedRef = useRef<() => void>(() => {})
  onRunFinishedRef.current = () => {
    void loadRuns()
    onChanged()
  }

  // The run's own turn, polled while active so a live run streams in, then read
  // back whole from the persisted session once it finishes.
  useEffect(() => {
    if (!openRun) {
      setRun(null)
      setRunRunning(false)
      setRunError(null)
      return
    }
    let live = true
    let timer: ReturnType<typeof setTimeout> | undefined
    let wasRunning = false
    setRun(null)
    setRunRunning(false)
    setRunError(null)
    const poll = (): void => {
      void api<{ running: boolean; failure: string | null; messages: TranscriptMessage[] }>('run-status', { id: openRun })
        .then((res) => {
          if (!live) return
          setRun(res.messages.map((entry, index) => ({ ...entry, id: `run-${index}` })))
          setRunRunning(res.running)
          if (!res.running && res.failure && res.messages.length === 0) {
            setRunError(res.failure)
          }
          if (res.running) {
            wasRunning = true
            timer = setTimeout(poll, 700)
          } else if (wasRunning) {
            wasRunning = false
            onRunFinishedRef.current()
          }
        })
        .catch((error) => {
          if (live) {
            setRunRunning(false)
            setRunError(message(error))
          }
        })
    }
    poll()
    return () => {
      live = false
      if (timer) clearTimeout(timer)
    }
  }, [openRun])

  /** Fires it now and opens the run it made right away so the person can follow along. */
  async function runNow(): Promise<void> {
    setNotice(null)
    setWorking(true)
    try {
      const result = await api<{ runId?: string; running?: boolean; failure?: string | null }>('routine-run', { id: routine.id, async: true })
      if (result.runId) setOpenRun(result.runId)
      await loadRuns()
      if (!result.runId && result.failure) setNotice({ text: result.failure, error: true })
      onChanged()
    } catch (error) {
      setNotice({ text: message(error), error: true })
    } finally {
      setWorking(false)
    }
  }

  async function toggle(): Promise<void> {
    try {
      await api('routine-enable', { id: routine.id, enabled: !routine.enabled })
      onChanged()
    } catch (error) {
      setNotice({ text: message(error), error: true })
    }
  }

  async function remove(): Promise<void> {
    if (!(await confirm({
      title: 'Remove routine?',
      message: `Remove the routine “${routine.name ?? routine.prompt}”?`,
      confirmLabel: 'Remove',
      tone: 'danger',
    }))) return
    try {
      await api('routine-remove', { id: routine.id })
      onBack?.()
      onChanged()
    } catch (error) {
      setNotice({ text: message(error), error: true })
    }
  }

  const next = routine.enabled
    ? routine.nextRunAt ? formatWhen(routine.nextRunAt, 'absolute') : 'Enabled'
    : 'Paused'
  const selectedRun = runs?.find((entry) => entry.id === openRun)

  return <Panel
    inSplit={inSplit}
    notice={notice}
    onDismiss={() => setNotice(null)}
    head={<PageHeader
      back={!inSplit && onBack ? <button className="settings-back" type="button" onClick={onBack}><Icon name="arrow-left" /><span>Routines</span></button> : undefined}
      title={<span className="routine-detail-title">
        <span className="routine-icon-anchor" ref={iconMenuRef}>
          <button
            className="routine-detail-mark"
            type="button"
            title="Change icon"
            aria-label="Change routine icon"
            aria-expanded={iconMenuOpen}
            onClick={() => setIconMenuOpen((open) => !open)}
          >
            <Icon name={routineMark(routine.icon)} size={18} />
            <span className={`routine-state-mark ${routine.finished ? 'finished' : routine.enabled ? 'enabled' : 'paused'}`} aria-hidden="true" />
          </button>
          {iconMenuOpen && <div className="routine-icon-menu" role="dialog" aria-label="Choose routine icon">
            <div className="routine-icon-grid">
              {PROJECT_ICONS.map((choice) => <button
                key={choice.id}
                type="button"
                className={`routine-icon-option${routine.icon === choice.id ? ' active' : ''}`}
                title={choice.label}
                aria-label={choice.label}
                onClick={() => void pickIcon(choice.id)}
              >
                <Icon name={projectMark(choice.id)} size={16} />
              </button>)}
            </div>
            {routine.icon && <button className="routine-icon-reset" type="button" onClick={() => void pickIcon('')}>Use default icon</button>}
          </div>}
        </span>
        <span>{routine.name ?? routine.prompt}</span>
      </span>}
      description={routine.name ? routine.prompt : undefined}
    />}
  >
    <div className="routine-overview">
      <div className="routine-overview-data">
        <div className="routine-fact"><span className="routine-fact-label">Schedule</span><strong className="routine-fact-value">{routine.whenLabel}</strong></div>
        <div className="routine-fact"><span className="routine-fact-label">Deliver to</span><strong className="routine-fact-value">{routine.targetLabel}</strong></div>
        <div className="routine-fact"><span className="routine-fact-label">{routine.finished ? 'State' : routine.lastRunAt ? 'Last run' : 'Next run'}</span><strong className={`routine-fact-value${routine.lastResult === 'error' ? ' failed' : ''}`}>{routine.finished ? 'Finished' : routine.lastRunAt ? `${formatWhen(routine.lastRunAt)}${routine.lastResult === 'error' ? ' · failed' : ''}` : next}</strong></div>
      </div>
      <div className="routine-actions">
        <button className="button primary" type="button" disabled={working} onClick={() => void runNow()}><Icon name="play" size={13} /> {working ? 'Running…' : 'Run now'}</button>
        <button className="button" type="button" onClick={() => setEditing(true)}><Icon name="edit" size={14} /> Edit</button>
        <button className="button" type="button" onClick={() => void toggle()}>{routine.enabled ? 'Pause' : 'Enable'}</button>
        <button className="button danger" type="button" onClick={() => void remove()}>Remove</button>
      </div>
    </div>
    {routine.allow?.length ? <p className="routine-grants"><Icon name="shield" size={14} /><span>May use {routine.allow.join(', ')} while unattended</span></p> : null}
    {routine.silentLabel ? <p className="routine-grants"><Icon name="bell-off" size={14} /><span>{routine.silentLabel}</span></p> : null}

    <section className="routine-runs" aria-labelledby="routine-runs-title">
      <div className="routine-section-head">
        <div><h3 id="routine-runs-title">Runs</h3><p className="routine-section-subtitle">{runs === null ? 'Reading run history' : runs.length >= total ? `${total} ${total === 1 ? 'run' : 'runs'}` : `${runs.length} of ${total} runs`}</p></div>
        {runs && runs.length > 0 && <span className="routine-runs-count">{runs.length}</span>}
      </div>
      {runsError ? <div className="panel-state"><p>Could not read run history: {runsError}</p><button className="button" type="button" onClick={() => void retryRuns()}>Try again</button></div>
        : runs === null ? <p className="list-empty">Reading runs…</p>
        : runs.length === 0 ? <div className="routine-runs-empty"><Icon name="clock" size={18} /><span>No runs yet. Run it now or wait for its next scheduled time.</span></div>
        : <div className="routine-runs-layout">
          <div className="run-list" ref={listRef}>
            {runs.map((entry, index) => <button
              key={entry.id}
              type="button"
              className={`run-row ${entry.id === openRun ? 'active' : ''}`}
              aria-current={entry.id === openRun ? 'true' : undefined}
              onClick={() => setOpenRun(entry.id)}
            >
              <span className="run-row-marker" aria-hidden="true" />
              <span className="run-row-copy"><strong>{index === 0 ? 'Latest run' : `Run ${total - index}`}</strong><span className="run-when">{formatWhen(entry.at, 'absolute')}</span></span>
              <Icon className="run-row-chevron" name="chevron" size={15} />
            </button>)}
            {/* The last thing in the list is the ask for more: scrolled into view,
                it brings the next page, so the history loads as it is read. */}
            {runs.length < total && <span ref={sentinelRef} className="run-list-sentinel" aria-hidden="true" />}
          </div>
          <div className="run-output" aria-live="polite">
            <div className="run-output-head"><span>{selectedRun ? formatWhen(selectedRun.at, 'absolute') : (runRunning ? 'Just now' : 'Select a run')}</span>{(selectedRun || runRunning) && <span>{runRunning ? 'Running…' : 'Run output'}</span>}</div>
            {runError ? <div className="panel-state"><p>Could not read this run: {runError}</p></div>
              : run === null ? <p className="list-empty">Reading run…</p>
              : run.length > 0
                ? <div className="routines-thread"><MessageList messages={run} thinking={chat.thinking} busy={runRunning} /></div>
                : runRunning
                  ? <div className="routine-run-waiting" role="status">
                      <BotAvatar avatar={botAvatarOf({ id: openRun ?? routine.id, name: routine.name ?? routine.prompt })} size={54} animated state="running" />
                      <span className="glare">Running…</span>
                    </div>
                  : <p className="list-empty">This run has no transcript.</p>}
          </div>
        </div>}
    </section>
    {editing && <EditRoutine
      routine={routine}
      chatId={chatId}
      onClose={() => setEditing(false)}
      onSaved={() => {
        setEditing(false)
        onChanged()
      }}
    />}
  </Panel>
}

const WEEKDAY_CODES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const
const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const

function formatEveryInput(when: RoutineWhen): string {
  if (when.kind !== 'every') return '1h'
  if (when.minutes < 1) return `${Math.max(1, Math.round(when.minutes * 60))}s`
  if (when.minutes % 1440 === 0) return `${when.minutes / 1440}d`
  if (when.minutes % 60 === 0) return `${when.minutes / 60}h`
  return `${when.minutes}m`
}

function EditRoutine({
  routine,
  chatId,
  onClose,
  onSaved,
}: {
  routine: RoutineSummary
  chatId: string
  onClose(): void
  onSaved(): void
}) {
  const [name, setName] = useState(routine.name ?? '')
  const [icon, setIcon] = useState<ProjectIcon | ''>(routine.icon ?? '')
  const [prompt, setPrompt] = useState(routine.prompt)
  const [scheduleKind, setScheduleKind] = useState<'every' | 'at'>(routine.when.kind)
  const [every, setEvery] = useState(formatEveryInput(routine.when))
  const [at, setAt] = useState(routine.when.kind === 'at' ? routine.when.time : '08:00')
  const [days, setDays] = useState<number[]>(routine.when.kind === 'at' ? (routine.when.days ?? []) : [])
  const [dayOfMonth, setDayOfMonth] = useState(routine.when.kind === 'at' && routine.when.dayOfMonth ? routine.when.dayOfMonth.join(', ') : '')
  const [gateway, setGateway] = useState<SendTarget['gateway']>(routine.target.gateway)
  const [target, setTarget] = useState(
    routine.target.gateway === 'none'
      ? ''
      : routine.target.gateway === 'web'
        ? (routine.target.chatId || chatId)
        : routine.target.chatId,
  )
  const [silent, setSilent] = useState(routine.silent === true || routine.silentLabel !== null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  function toggleDay(day: number): void {
    setDayOfMonth('')
    setDays((current) => (current.includes(day) ? current.filter((d) => d !== day) : [...current, day].sort((a, b) => a - b)))
  }

  async function save(): Promise<void> {
    const trimmedPrompt = prompt.trim()
    if (!trimmedPrompt) {
      setError('A prompt is required.')
      return
    }
    setError(null)
    setSaving(true)
    try {
      const payload: Record<string, unknown> = {
        id: routine.id,
        name: name.trim(),
        icon,
        prompt: trimmedPrompt,
        silent,
        target: gateway === 'none'
          ? { gateway: 'none' }
          : { gateway, chatId: gateway === 'web' ? (target.trim() || chatId) : target.trim() },
      }
      if (scheduleKind === 'every') {
        payload.every = every.trim()
      } else {
        payload.at = at.trim()
        const monthDays = dayOfMonth.split(',').map((item) => item.trim()).filter(Boolean)
        if (monthDays.length > 0) {
          payload.dayOfMonth = monthDays
        } else if (days.length > 0) {
          payload.days = days.map((d) => WEEKDAY_CODES[d]!).filter(Boolean)
        }
        if (routine.when.kind === 'at' && routine.when.month?.length) {
          payload.month = routine.when.month.map(String)
        }
      }
      await api('routine-update', payload)
      onSaved()
    } catch (err) {
      setError(message(err))
    } finally {
      setSaving(false)
    }
  }

  return <div className="routine-drawer-layer" role="dialog" aria-modal="true" aria-label="Edit routine">
    <button className="routine-drawer-scrim" type="button" aria-label="Close edit routine" onClick={onClose} />
    <div className="routine-drawer">
      <Panel
        notice={error ? { text: error, error: true } : null}
        onDismiss={() => setError(null)}
        head={<PageHeader
          back={<button className="settings-back" type="button" onClick={onClose}><Icon name="x" /><span>Close</span></button>}
          title="Edit routine"
          description="Update the name, icon, instruction, schedule, or delivery."
        />}
      >
        <div className="routine-create-form">
          <Field className="full" label="Name">
            <input value={name} onChange={(event) => setName(event.target.value)} placeholder="Short title" />
          </Field>

          <div className="routine-edit-section">
            <span className="routine-form-heading">Icon</span>
            <div className="routine-edit-icons">
              {PROJECT_ICONS.map((choice) => <button
                key={choice.id}
                type="button"
                className={`routine-icon-option${icon === choice.id ? ' active' : ''}`}
                title={choice.label}
                aria-label={choice.label}
                onClick={() => setIcon((current) => (current === choice.id ? '' : choice.id))}
              >
                <Icon name={projectMark(choice.id)} size={16} />
              </button>)}
            </div>
          </div>

          <Field className="full" label="Instruction">
            <textarea value={prompt} onChange={(event) => setPrompt(event.target.value)} rows={4} />
          </Field>

          <div className="routine-edit-section">
            <span className="routine-form-heading"><Icon name="clock" size={15} /><span>Schedule</span></span>
            <fieldset className="routine-filter-pills" aria-label="Schedule type">
              <button type="button" className={`routine-filter-pill${scheduleKind === 'every' ? ' active' : ''}`} onClick={() => setScheduleKind('every')}>Interval</button>
              <button type="button" className={`routine-filter-pill${scheduleKind === 'at' ? ' active' : ''}`} onClick={() => setScheduleKind('at')}>Clock time</button>
            </fieldset>
            {scheduleKind === 'every' ? <Field label="Every">
              <input value={every} onChange={(event) => setEvery(event.target.value)} placeholder="2h, 30m, 1d" />
              <small>Seconds (30s), minutes (30m), hours (2h), or days (1d).</small>
            </Field> : <>
              <div className="form-grid">
                <Field label="Time">
                  <input type="time" value={at} onChange={(event) => setAt(event.target.value)} />
                </Field>
                <Field label="Days of month">
                  <input
                    value={dayOfMonth}
                    onChange={(event) => {
                      setDayOfMonth(event.target.value)
                      if (event.target.value.trim()) setDays([])
                    }}
                    placeholder="e.g. 1, 15 (optional)"
                  />
                </Field>
              </div>
              <fieldset className="routine-edit-days" aria-label="Days of the week">
                {WEEKDAY_LABELS.map((label, index) => <button
                  key={label}
                  type="button"
                  className={`routine-filter-pill${days.includes(index) ? ' active' : ''}`}
                  aria-pressed={days.includes(index)}
                  onClick={() => toggleDay(index)}
                >
                  {label}
                </button>)}
              </fieldset>
            </>}
          </div>

          <div className="routine-destination">
            <div className="routine-form-heading"><Icon name="globe" size={15} /><span>Delivery destination</span></div>
            <div className="form-grid">
              <Field label="Service"><Select
                label="Service"
                value={gateway}
                choices={GATEWAYS.map(([value, label]) => ({ value, label }))}
                onChange={(next) => {
                  const picked = next as SendTarget['gateway']
                  setGateway(picked)
                  if (picked === 'web') setTarget(routine.target.gateway === 'web' ? routine.target.chatId : chatId)
                  else if (picked === 'none') setTarget('')
                  else if (picked === routine.target.gateway) setTarget(routine.target.chatId)
                  else setTarget('')
                }}
              /></Field>
              <Field label="Chat id"><input value={target} onChange={(event) => setTarget(event.target.value)} placeholder="a chat or channel id" disabled={gateway === 'web' || gateway === 'none'} /><small>{gateway === 'web' ? 'Web chat.' : gateway === 'none' ? 'Kept on the Routines screen — no chat.' : 'The chat to post into.'}</small></Field>
            </div>
          </div>

          <label className="routine-edit-toggle">
            <input type="checkbox" checked={silent} onChange={(event) => setSilent(event.target.checked)} />
            <span>Stay silent when there is nothing to report</span>
          </label>

          <div className="ask-actions">
            <button className="button primary" type="button" disabled={saving || !prompt.trim()} onClick={() => void save()}>{saving ? 'Saving…' : 'Save changes'}</button>
            <button className="button" type="button" onClick={onClose}>Cancel</button>
          </div>
        </div>
      </Panel>
    </div>
  </div>
}

function NewRoutine({ chatId, chat, initialAsk = '', onBack, inSplit }: { chatId: string; chat: RoutinesChat; initialAsk?: string; onBack(): void; inSplit?: boolean }) {
  const [ask, setAsk] = useState(initialAsk)
  const [gateway, setGateway] = useState<SendTarget['gateway']>('web')
  const [target, setTarget] = useState(chatId)
  /** Where the creation turn starts in the chat's transcript; null until asked. */
  const [createdFrom, setCreatedFrom] = useState<number | null>(null)

  function create(): void {
    const text = ask.trim()
    if (!text) return
    // Taken before the turn starts: everything from here on is this ask and
    // Milo's answer to it, so the wait and the permission prompt stay beside it.
    setCreatedFrom((from) => from ?? chat.messages.length)
    setAsk('')
    // The destination is the one thing the sentence does not have to carry. It
    // is pinned on the turn, so a routine named for Telegram is made for
    // Telegram even though the chat it was asked in is this one.
    chat.send(text, gateway === 'web'
      ? { gateway: 'web', chatId }
      : { gateway, chatId: gateway === 'none' ? chatId : target.trim() })
  }

  /** What has been asked here and answered here: nothing until the first ask. */
  const thread = createdFrom === null ? [] : chat.messages.slice(createdFrom)

  useEffect(() => {
    const previous = document.activeElement
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onBack()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus()
    }
  }, [onBack])

  return <div className="routine-drawer-layer" role="dialog" aria-modal="true" aria-label="New routine">
  <button className="routine-drawer-scrim" type="button" aria-label="Close new routine" onClick={onBack} />
  <div className="routine-drawer">
  <Panel head={<PageHeader
    back={<button className="settings-back" type="button" onClick={onBack}><Icon name="x" /><span>Close</span></button>}
    title="New routine"
    description="Describe the task and schedule. Milo will turn your request into a routine."
  />}>
    <div className="routine-create-form">
      <Field className="full" label="What should Milo do, and when?">
        <textarea value={ask} onChange={(event) => setAsk(event.target.value)} rows={3} placeholder="Every weekday at 8, look at the repo and tell me what moved." />
      </Field>
      {createdFrom === null && <div className="suggestion-grid routine-starters">
        {ROUTINE_STARTERS.map((starter) => <button
          key={starter.title}
          type="button"
          className="suggestion"
          title={starter.detail}
          onClick={() => setAsk(starter.prompt)}
        >
          <Icon name={starter.icon} size={16} />
          <span>{starter.title}</span>
        </button>)}
      </div>}
      <div className="routine-destination">
        <div className="routine-form-heading"><Icon name="globe" size={15} /><span>Delivery destination</span></div>
        <div className="form-grid">
          <Field label="Service"><Select
            label="Service"
            value={gateway}
            choices={GATEWAYS.map(([value, label]) => ({ value, label }))}
            onChange={(next) => {
              const picked = next as SendTarget['gateway']
              setGateway(picked)
              setTarget(picked === 'web' ? chatId : '')
            }}
          /></Field>
          <Field label="Chat id"><input value={target} onChange={(event) => setTarget(event.target.value)} placeholder="a chat or channel id" disabled={gateway === 'web' || gateway === 'none'} /><small>{gateway === 'web' ? 'This browser’s chat.' : gateway === 'none' ? 'Kept on the Routines screen — no chat.' : 'The chat to post into.'}</small></Field>
        </div>
      </div>
      <div className="ask-actions">
        <button className="button primary" type="button" disabled={!ask.trim() || chat.busy || chat.connection !== 'online'} onClick={create}>{chat.busy ? 'Milo is on it…' : 'Create routine'}</button>
        {inSplit && <button className="button" type="button" onClick={onBack}>Cancel</button>}
        {chat.connection !== 'online' && <ConnectionChip state={chat.connection} />}
      </div>
    </div>
    {thread.length > 0 && <div className="routines-thread">
      <div className="routine-thread-heading"><h3>Routine setup</h3><p className="routine-thread-subtitle">Milo’s questions and confirmation appear here.</p></div>
      <MessageList messages={thread} thinking={chat.thinking} />
      {chat.pendingPermission && <article className="message assistant">
        <Permissions request={chat.pendingPermission.request} expiresAt={chat.pendingPermission.expiresAt} onDecision={(action) => chat.decide(action)} />
      </article>}
    </div>}
  </Panel>
  </div>
  </div>
}
