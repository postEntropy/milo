import { isImage } from '../../src/core/media-kinds.js'
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { api, uploadFile, withToken } from './lib/api.js'
import { copyText } from './lib/clipboard.js'
import { message } from './lib/format.js'
import { isPhone, usePhone } from './lib/phone.js'
import { randomUUID } from './lib/uuid.js'
import { trackVisualViewport } from './lib/viewport.js'
import { MiloSocket, type ConnectionStatus } from './lib/ws.js'
import { Composer, type ComposerHandle } from './chat/Composer.js'
import { MessageList } from './chat/MessageList.js'
import type { ChatMessage } from './chat/message.js'
import { takeSmoothDeltas, withDelta, type PendingDelta } from './chat/parts.js'
import { applyDeltas, applyEvent, finalizedThoughtMs, settled } from './chat/frames.js'
import { buildSuggestions } from './chat/suggestions.js'
import { Permissions } from './chat/Permissions.js'
import { Email } from './email/Email.js'
import { settingsSectionFromPath } from './settings/sections.js'
import { Panel } from './panel/Panel.js'
import type { BotAuthor, ClientFrame, ServerFrame, PermissionRequest, PanelInput, PanelView, JobView, MessageMentionRef, SendTarget, ThinkingDisplay } from '@protocol'
import type { CrewBot } from '../../src/core/crew.js'
import { BotAvatar, botAvatarOf } from './crew/BotAvatar.js'
import { SessionRow } from './sessions/SessionRow.js'
import { SessionFolder } from './sessions/Folder.js'
import type { SessionSummary } from './sessions/types.js'
import { chatSessions } from './sessions/scopes.js'
import { projectMark } from './work/marks.js'
import type { ProjectView } from '../../src/core/projects.ts'
import { formatUpdateCount, type UpdateBadgeSummary } from '../../src/core/update.ts'
import { Icon } from './ui/Icons.js'
import { ConnectionChip } from './ui/ConnectionChip.js'
import { ConfirmHost, confirm } from './ui/Confirm.js'
import { Notice, useAutoDismiss, type Report } from './ui/Notice.js'
import { MiloMark } from './ui/MiloMark.js'
import type { RoutinesRoute } from './routines/Routines.js'
import type { CrewRoute } from './crew/Crew.js'

const Analytics = lazy(() => import('./analytics/Analytics.js').then((m) => ({ default: m.Analytics })))
const Crew = lazy(() => import('./crew/Crew.js').then((m) => ({ default: m.Crew })))
const Routines = lazy(() => import('./routines/Routines.js').then((m) => ({ default: m.Routines })))
const TaskLists = lazy(() => import('./tasks/TaskLists.js').then((m) => ({ default: m.TaskLists })))
const Settings = lazy(() => import('./settings/Settings.js').then((m) => ({ default: m.Settings })))
const FolderInspector = lazy(() => import('./work/FolderInspector.js').then((m) => ({ default: m.FolderInspector })))
import {
  COLOR_PALETTE_PRESETS,
  DEFAULT_PALETTE_STATE,
  applyColorPalette,
  effectivePaletteId,
  readStoredPalette,
  resolveColorPaletteId,
  writeStoredPalette,
  type ColorPaletteId,
  type PaletteState,
} from './theme/palettes.js'

type PendingPermission = { id: string; request: PermissionRequest; expiresAt: number }
type PendingMessage = { id: string; session: string; text: string; fileNames: string[]; at: number; state: 'sending' | 'queued' | 'failed'; detail?: string }
const PENDING_MESSAGES_KEY = 'milo-pending-messages'

function readPendingMessages(): PendingMessage[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(PENDING_MESSAGES_KEY) ?? '[]')
    if (!Array.isArray(value)) return []
    return value.filter((item): item is PendingMessage => item && typeof item.id === 'string' && typeof item.session === 'string' && typeof item.text === 'string' && Array.isArray(item.fileNames) && typeof item.at === 'number')
      .map((item) => ({ ...item, state: 'failed', detail: `Milo could not confirm this message after the page closed. Check the session before sending again.${item.fileNames.length ? ' Attachments must be selected again.' : ''}` }))
  } catch { return [] }
}
type SessionGroup = { label: string; sessions: SessionSummary[] }
type NewSessionContext = {
  project?: string
  firstMessage?: string
  plan?: boolean
  botId?: string
  force?: boolean
  onError?: (error: unknown) => void
}
/** A past turn the search box found, with the session it belongs to. */
type HistoryHit = { session: string; at: string; kind: string; text: string }

type View = 'chat' | 'settings' | 'routines' | 'tasks' | 'work' | 'email' | 'analytics' | 'crew'

/** The address each screen lives at, so a link can be shared and Back works. */
const VIEW_PATH: Record<View, string> = { chat: '/', routines: '/routines', tasks: '/tasks', work: '/work', email: '/email', analytics: '/analytics', crew: '/crew', settings: '/settings' }

/** Which screen a path names; anything that is not one of them is the chat. */
function viewFromPath(pathname: string): View {
  const path = pathname.replace(/\/+$/, '') || '/'
  if (path === VIEW_PATH.settings || settingsSectionFromPath(path)) return 'settings'
  if (path === VIEW_PATH.email || path.startsWith(`${VIEW_PATH.email}/`)) return 'email'
  if (path === VIEW_PATH.tasks || path.startsWith(`${VIEW_PATH.tasks}/`)) return 'tasks'
  if (path === VIEW_PATH.routines || path.startsWith(`${VIEW_PATH.routines}/`)) return 'routines'
  if (path === VIEW_PATH.work || path.startsWith(`${VIEW_PATH.work}/`)) return 'work'
  if (path === VIEW_PATH.crew || path.startsWith(`${VIEW_PATH.crew}/`)) return 'crew'
  for (const [view, at] of Object.entries(VIEW_PATH) as Array<[View, string]>) {
    if (at === path) return view
  }
  return 'chat'
}

/**
 * What the Email screen is showing, from its own path: null is the inbox, `new`
 * the composer, anything else a thread id. It lives in the address bar so the
 * browser's Back leaves a thread for the inbox instead of leaving the app.
 */
function emailRouteFromPath(pathname: string): string | null {
  const path = pathname.replace(/\/+$/, '') || '/'
  if (path === VIEW_PATH.email) return null
  const match = /^\/email\/(.+)$/.exec(path)
  return match ? decodeURIComponent(match[1]!) : null
}

function tasksRouteFromPath(pathname: string): string | null {
  const path = pathname.replace(/\/+$/, '') || '/'
  const match = /^\/tasks\/(.+)$/.exec(path)
  return match ? decodeURIComponent(match[1]!) : null
}

function routinesRouteFromPath(pathname: string): RoutinesRoute {
  const path = pathname.replace(/\/+$/, '') || '/'
  const match = /^\/routines\/([^/]+)(?:\/([^/]+))?$/.exec(path)
  if (!match) return { routineId: null, runId: null }
  return {
    routineId: decodeURIComponent(match[1]!),
    runId: match[2] ? decodeURIComponent(match[2]) : null,
  }
}

function workRouteFromPath(pathname: string): string | null {
  const path = pathname.replace(/\/+$/, '') || '/'
  const match = /^\/work\/(.+)$/.exec(path)
  return match ? decodeURIComponent(match[1]!) : null
}

function chatSessionFromPath(pathname: string): string | null {
  const path = pathname.replace(/\/+$/, '') || '/'
  const match = /^\/s\/([a-z]+-[a-z]+-\d{1,3})$/.exec(path)
  return match ? match[1]! : null
}

function crewRouteFromPath(pathname: string): CrewRoute {
  const path = pathname.replace(/\/+$/, '') || '/'
  const botMatch = /^\/crew\/bot\/([^/]+)$/.exec(path)
  if (botMatch) return { kind: 'bot', id: decodeURIComponent(botMatch[1]!) }
  return null
}

export default function App() {
  const [chatId, setChatId] = useState(
    () => localStorage.getItem('milo-chat') || localStorage.getItem('milo-conversation') || randomUUID(),
  )
  const [sessionId, setSessionId] = useState('')
  const [analyticsSession, setAnalyticsSession] = useState<{ id: string; label: string } | null>(null)
  /** The session the socket is speaking to, for callbacks that outlive this render. */
  const sessionIdRef = useRef('')
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [switchingSession, setSwitchingSession] = useState(false)
  const sessionSwitchEpoch = useRef(0)
  const [pendingMessages, setPendingMessages] = useState<PendingMessage[]>(readPendingMessages)
  const pendingMessagesRef = useRef(pendingMessages)
  const sendTails = useRef(new Map<string, Promise<void>>())
  const pendingFiles = useRef(new Map<string, File[]>())
  const changePending = useCallback((change: (items: PendingMessage[]) => PendingMessage[]): void => {
    const next = change(pendingMessagesRef.current)
    localStorage.setItem(PENDING_MESSAGES_KEY, JSON.stringify(next))
    pendingMessagesRef.current = next
    setPendingMessages(next)
  }, [])
  const [sessions, setSessions] = useState<SessionSummary[]>([])
  /** Ideas the model drew for the empty home; null until they arrive. */
  const [ideas, setIdeas] = useState<{ title: string; prompt: string; symbol?: string }[] | null>(null)
  /** The budget the request is measured against, for the meter; null until read. */
  const [contextBudget, setContextBudget] = useState<number | null>(null)
  const [search, setSearch] = useState('')
  /** What the past turns said about the search, and null when nothing is searched. */
  const [historyHits, setHistoryHits] = useState<HistoryHit[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [queued, setQueued] = useState(0)
  /** Whether this session's turns are proposing rather than working. */
  const [plan, setPlan] = useState(false)
  /**
   * How many messages there were when plan mode went on. The approval belongs to the
   * turn that ran *under* the plan, not to whatever the thread said before it.
   */
  const [planSince, setPlanSince] = useState(0)
  const [pendingPermission, setPendingPermission] = useState<PendingPermission | null>(null)
  /** Counts finished turns: the routines screen re-reads its list when one ends. */
  const [turnEnds, setTurnEnds] = useState(0)
  /** Remembered folders across this install, ordered by most recent use. */
  const [projects, setProjects] = useState<ProjectView[] | null>(null)
  const [sessionProject, setSessionProject] = useState<ProjectView | null>(null)
  const [sessionBot, setSessionBot] = useState<BotAuthor | null>(null)
  const [crewBots, setCrewBots] = useState<CrewBot[]>([])
  /** Bumped when the server says a routine ran, so the history on screen re-reads. */
  const [routinesTick, setRoutinesTick] = useState(0)
  const [crewTick, setCrewTick] = useState(0)
  const [thinking, setThinking] = useState<ThinkingDisplay>('expanded')
  const [effort, setEffort] = useState<'low' | 'medium' | 'high'>('medium')
  const [identity, setIdentity] = useState({ provider: 'milo', providerName: 'Milo', model: '' })
  const [connection, setConnection] = useState<ConnectionStatus>({ state: 'connecting' })
  const [view, setViewRaw] = useState<View>(() => viewFromPath(location.pathname))
  /** The screen in front, for callbacks that outlive this render. */
  const viewRef = useRef<View>(view)
  /** The Email screen's place within its own path: null inbox, `new` compose, else a thread. */
  const [emailRoute, setEmailRoute] = useState<string | null>(() => emailRouteFromPath(location.pathname))
  const [tasksRoute, setTasksRoute] = useState<string | null>(() => tasksRouteFromPath(location.pathname))
  const [routinesRoute, setRoutinesRoute] = useState<RoutinesRoute>(() => routinesRouteFromPath(location.pathname))
  const [workRoute, setWorkRoute] = useState<string | null>(() => workRouteFromPath(location.pathname))
  const [crewRoute, setCrewRoute] = useState<CrewRoute>(() => crewRouteFromPath(location.pathname))
  const pendingSessionPath = useRef<string | null>(chatSessionFromPath(location.pathname))
  /** Mail that arrived since the person last looked at the inbox, for the Email tab's badge. */
  const [mailUnread, setMailUnread] = useState<{ count: number; more: boolean } | null>(null)
  const [mailConnected, setMailConnected] = useState(false)
  /** Latest local update summary (incoming commit count & active state) for sidebar badge. */
  const [updateBadge, setUpdateBadge] = useState<UpdateBadgeSummary | null>(null)
  const [updatesTick, setUpdatesTick] = useState(0)
  /** The section open in Settings; null is the index of them, which a phone shows first. */
  const [settingsSection, setSettingsSection] = useState<string | null>(() => settingsSectionFromPath(location.pathname))
  /** Whether the settings hold edits that were never saved. */
  const [settingsDirty, setSettingsDirty] = useState(false)
  const discardSettings = useCallback((): Promise<boolean> => confirm({
    title: 'Discard changes?',
    message: 'You have unsaved settings changes.',
    confirmLabel: 'Discard',
    tone: 'danger',
  }), [])

  /** Changes screen, asking first when leaving Settings would throw away edits. */
  const setView = useCallback((next: View): void => {
    if (view === 'settings' && next !== 'settings' && settingsDirty) {
      void discardSettings().then((ok) => { if (ok) setViewRaw(next) })
      return
    }
    setViewRaw(next)
  }, [view, settingsDirty, discardSettings])
  const [sidebarOpen, setSidebarOpen] = useState(false)
  /** The phone's session search, folded behind its own icon until it is asked for. */
  const [searchOpen, setSearchOpen] = useState(false)
  const searchRef = useRef<HTMLInputElement>(null)
  /** The desktop sidebar, folded away; the phone keeps its drawer instead. */
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try { return localStorage.getItem('milo-sidebar') === 'collapsed' } catch { return false }
  })
  const [folderOpen, setFolderOpen] = useState(false)
  const [paletteMenuOpen, setPaletteMenuOpen] = useState(false)
  const [paletteMenuClosing, setPaletteMenuClosing] = useState(false)
  const paletteMenuRef = useRef<HTMLDivElement>(null)
  const paletteMenuTriggerRef = useRef<HTMLButtonElement>(null)
  const closePaletteMenu = useCallback((): void => {
    setPaletteMenuOpen(false)
    setPaletteMenuClosing(true)
  }, [])
  useEffect(() => {
    if (!paletteMenuOpen) return
    const closeOutside = (event: PointerEvent): void => {
      const target = event.target as Node
      if (!paletteMenuRef.current?.contains(target) && !paletteMenuTriggerRef.current?.contains(target)) closePaletteMenu()
    }
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') closePaletteMenu()
    }
    document.addEventListener('pointerdown', closeOutside)
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('pointerdown', closeOutside)
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [paletteMenuOpen, closePaletteMenu])
  /**
   * The panel beside the chat: the tabs Milo opened, and whether it is folded away.
   * The tabs are session state and always come back. Whether the column is out is
   * the person's own choice, so it starts folded — Milo showing something reveals
   * the panel for the sitting, it does not decide that it is open every time this
   * chat is opened.
   */
  const [panel, setPanel] = useState<PanelView | null>(null)
  /** The background jobs still running, for the strip above the composer. */
  const [jobs, setJobs] = useState<JobView[]>([])
  const [panelOpen, setPanelOpen] = useState(() => {
    try { return localStorage.getItem('milo-panel') === 'open' } catch { return false }
  })
  /** A tab opened while the panel was folded away, for the dot on its toggle. */
  const [panelNew, setPanelNew] = useState(false)
  const panelTabCount = useRef(0)
  const [theme, setTheme] = useState(() => localStorage.getItem('milo-theme') ?? 'system')
  const [localPalette, setLocalPalette] = useState<ColorPaletteId>(() => readStoredPalette())
  const [sharedPalette, setSharedPalette] = useState<PaletteState>(DEFAULT_PALETTE_STATE)
  const effectivePalette = effectivePaletteId(localPalette, sharedPalette)
  const [notice, setNotice] = useState<Notice | null>(null)
  useAutoDismiss(notice, setNotice)
  /** Bumped to hand the cursor to the composer, e.g. once a new session opens. */
  const [composerFocus, setComposerFocus] = useState(0)
  const socket = useMemo(() => new MiloSocket(), [])
  const composerRef = useRef<ComposerHandle>(null)
  const messagesRef = useRef<HTMLDivElement>(null)
  /** The dock the composer sits in, measured so the phone's thread can clear it. */
  const composerDockRef = useRef<HTMLDivElement>(null)
  /** Set when the person sends: their own message comes into view even from up here. */
  const followSend = useRef(false)
  /** Set when a session arrives, so opening one lands at its end, not its top. */
  const pinToEnd = useRef(false)
  /** The words a fork-and-resend or Settings help action owes: sent once the exact target session is connected. */
  const pendingSend = useRef<{ sessionId: string; text: string; mentions?: MessageMentionRef[] } | null>(null)
  /** Set when an edit is being written: the next send redoes from that turn. */
  const editingTurn = useRef<number | null>(null)
  /** The live `send`, for the frame handler, which is defined before it. */
  const sendRef = useRef<(text: string, mentions?: MessageMentionRef[]) => void>(() => {})
  /**
   * The tokens that have arrived since the last frame, by turn, and the frame that
   * will draw them. Gathering them here and drawing once a frame — rather than
   * once a token — is what keeps a fast answer from re-parsing and re-rendering
   * the whole thread on every one of its chunks.
   */
  const pendingDeltas = useRef(new Map<string, PendingDelta[]>())
  const drawFrame = useRef<number | null>(null)
  /** Active per-segment message row ids during a turn (keyed by turnId). */
  const activeBotMessageIds = useRef(new Map<string, { messageId: string; index: number; hasBot?: boolean; justSteeredText?: string }>())

  /** Whether what is showing is a phone's layout; the composer's dock reads it. */
  const phone = usePhone()
  /** Whether the thread is at its end; when it is not, the way back shows. */
  const [atEnd, setAtEnd] = useState(true)
  /** Whether the thread is following new output at its end; cleared only when the person scrolls up. */
  const stickToEnd = useRef(true)
  /** Last observed `scrollTop` of the thread scroller, so content growth never masquerades as scrolling up. */
  const lastScrollTop = useRef(0)
  /** What scrolls the thread: its own box on a wide screen, the page on a phone. */
  const threadScroller = useCallback((): HTMLElement | null => (
    isPhone() ? document.scrollingElement as HTMLElement | null : messagesRef.current
  ), [])
  const scrollThreadToEnd = useCallback((el: HTMLElement): void => {
    el.scrollTop = el.scrollHeight
    lastScrollTop.current = el.scrollTop
  }, [])
  const updateAtEnd = useCallback((): void => {
    const el = threadScroller()
    if (!el) return
    setAtEnd(el.scrollHeight - el.scrollTop - el.clientHeight < 120)
  }, [threadScroller])
  const handleThreadScroll = useCallback((): void => {
    const el = threadScroller()
    if (!el) return
    const top = el.scrollTop
    const dist = el.scrollHeight - top - el.clientHeight
    if (dist < 24) {
      stickToEnd.current = true
    } else if (top < lastScrollTop.current - 2) {
      // Only break auto-follow when the scroll position actually moved upward;
      // new tool lines or previews growing below the fold increase `dist` without scrolling up.
      stickToEnd.current = false
    }
    lastScrollTop.current = top
    setAtEnd(dist < 120)
  }, [threadScroller])
  // biome-ignore lint/correctness/useExhaustiveDependencies: recomputes when messages or view change
  useEffect(() => { updateAtEnd() }, [updateAtEnd, messages, view])
  useEffect(() => {
    // The element's own `scroll` covers a wide screen; the window's covers a phone,
    // where the page is the scroller. Each is inert on the other.
    window.addEventListener('resize', updateAtEnd)
    window.addEventListener('scroll', handleThreadScroll)
    return () => {
      window.removeEventListener('resize', updateAtEnd)
      window.removeEventListener('scroll', handleThreadScroll)
    }
  }, [updateAtEnd, handleThreadScroll])

  /**
   * The sidebar's mail badge: unread that arrived since the inbox was last looked
   * at. Asked for on load and on a slow interval — so a mail that lands while the
   * app is open appears without a reload — and again when the tab regains focus.
   */
  const refreshMailUnread = useCallback((): void => {
    if (!mailConnected) return
    void api<{ count: number; more: boolean }>('email-unread')
      .then(setMailUnread)
      // A background count that fails leaves the last one standing rather than
      // raising a notice once a minute.
      .catch(() => {})
  }, [mailConnected])

  useEffect(() => {
    if (!mailConnected) {
      setMailUnread(null)
      return
    }
    refreshMailUnread()
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') refreshMailUnread()
    }, 60_000)
    window.addEventListener('focus', refreshMailUnread)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', refreshMailUnread)
    }
  }, [mailConnected, refreshMailUnread])

  const refreshUpdateBadge = useCallback((): void => {
    void api<UpdateBadgeSummary>('update-summary')
      .then(setUpdateBadge)
      .catch(() => {})
  }, [])

  useEffect(() => {
    refreshUpdateBadge()
    window.addEventListener('focus', refreshUpdateBadge)
    return () => window.removeEventListener('focus', refreshUpdateBadge)
  }, [refreshUpdateBadge])

  /** Looking at the inbox is what clears the badge; the write itself is server-side. */
  const clearMailBadge = useCallback((): void => setMailUnread({ count: 0, more: false }), [])

  // The search the phone folded behind its icon takes the cursor the moment it opens.
  useEffect(() => {
    if (searchOpen) searchRef.current?.focus()
  }, [searchOpen])

  /** Puts that search away, and clears it so the list it narrowed is whole again. */
  function closeSearch(): void {
    setSearchOpen(false)
    setSearch('')
  }

  // The shell is the phone's visible area, so the keyboard never leaves the
  // composer stranded above a gap once it closes; see `trackVisualViewport`.
  useEffect(() => trackVisualViewport(), [])

  // A phone scrolls the page (see `styles.css`), so an open overlay has to lock it,
  // or the thread slides behind the drawer while it is showing.
  useEffect(() => {
    document.documentElement.classList.toggle('overlay-lock', isPhone() && (sidebarOpen || (view === 'chat' && panelOpen)))
  }, [sidebarOpen, view, panelOpen])

  /** The end of the thread, brought back into view rather than jumped to. */
  const jumpToEnd = useCallback((): void => {
    stickToEnd.current = true
    setAtEnd(true)
    const el = threadScroller()
    if (el) {
      lastScrollTop.current = el.scrollTop
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    }
  }, [threadScroller])

  /** Hands the words picked out of a reply to the composer, quoted. */
  const quoteIntoComposer = useCallback((text: string): void => {
    composerRef.current?.insertQuote(text)
  }, [])

  const fail = useCallback((error: unknown, report: Report = setNotice): void => {
    report({ text: error instanceof Error ? error.message : String(error), error: true })
  }, [])

  useEffect(() => {
    localStorage.setItem('milo-chat', chatId)
    localStorage.removeItem('milo-conversation')
    localStorage.setItem('milo-sidebar', sidebarCollapsed ? 'collapsed' : 'open')
    if (theme === 'system') localStorage.removeItem('milo-theme')
    else localStorage.setItem('milo-theme', theme)
  }, [chatId, theme, sidebarCollapsed])

  // The theme goes on the document as the app paints, and the phone's own bars take
  // its colour: the explicit choice and a system flip both land here. The `theme-color`
  // metas are re-created rather than edited — Safari reads that tag as it appears, so
  // editing the one already in the head changes nothing until a reload.
  useEffect(() => {
    const root = document.documentElement
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const apply = (): void => {
      root.dataset.theme = theme === 'dark' || (theme === 'system' && media.matches) ? 'dark' : 'light'
      const chrome = getComputedStyle(root).getPropertyValue('--bg').trim()
      // A phone says nothing here on purpose: the tag is what fills Safari's own bar
      // with a solid colour, and what makes a Home Screen app's bar translucent over
      // the page is its own key in the markup (`black-translucent`). A colour declared
      // here could only ever answer one of the two themes. A wide screen's browser is
      // not what the bar question was ever about.
      const solid = !isPhone()
      document.querySelectorAll('meta[name=theme-color]').forEach((meta) => {
        meta.remove()
        if (!solid) return
        meta.setAttribute('content', chrome)
        document.head.append(meta)
      })
    }
    apply()
    media.addEventListener('change', apply)
    return () => media.removeEventListener('change', apply)
  }, [theme])

  useEffect(() => {
    applyColorPalette(effectivePalette)
  }, [effectivePalette])

  const changePalette = useCallback(async (next: ColorPaletteId): Promise<void> => {
    const resolved = resolveColorPaletteId(next)
    if (!sharedPalette.sync) {
      writeStoredPalette(resolved)
      setLocalPalette(resolved)
      return
    }
    await api('save-config', { config: { palette: { sync: true, palette: resolved } } })
    setSharedPalette({ sync: true, palette: resolved })
  }, [sharedPalette.sync])

  const changePaletteSync = useCallback(async (sync: boolean): Promise<void> => {
    if (sync) {
      const chosen = effectivePalette
      await api('save-config', { config: { palette: { sync: true, palette: chosen } } })
      setSharedPalette({ sync: true, palette: chosen })
      return
    }
    await api('save-config', { config: { palette: { sync: false } } })
    setSharedPalette((current) => ({ ...current, sync: false }))
  }, [effectivePalette])

  const syncSharedPalette = useCallback((state: PaletteState): void => {
    setSharedPalette({ sync: Boolean(state.sync), palette: resolveColorPaletteId(state.palette) })
  }, [])

  /**
   * The screen is in the address bar: a session, the routines, and each settings
   * section are a place of their own (`/settings/display`), so a link can be
   * shared and the browser's own Back goes where it says. Changing screen or
   * section pushes a step; the Back button reads the path back.
   */
  useEffect(() => {
    let target: string = VIEW_PATH[view]
    if (view === 'settings') {
      target = settingsSection ? `/settings/${settingsSection}` : VIEW_PATH.settings
    } else if (view === 'email' && emailRoute) {
      target = `${VIEW_PATH.email}/${encodeURIComponent(emailRoute)}`
    } else if (view === 'tasks' && tasksRoute) {
      target = `${VIEW_PATH.tasks}/${encodeURIComponent(tasksRoute)}`
    } else if (view === 'routines' && routinesRoute.routineId) {
      target = routinesRoute.runId
        ? `${VIEW_PATH.routines}/${encodeURIComponent(routinesRoute.routineId)}/${encodeURIComponent(routinesRoute.runId)}`
        : `${VIEW_PATH.routines}/${encodeURIComponent(routinesRoute.routineId)}`
    } else if (view === 'work' && workRoute) {
      target = `${VIEW_PATH.work}/${encodeURIComponent(workRoute)}`
    } else if (view === 'crew' && crewRoute) {
      target = `${VIEW_PATH.crew}/bot/${encodeURIComponent(crewRoute.id)}`
    } else if (view === 'chat') {
      if (pendingSessionPath.current && !sessionId) return
      if (sessionId) target = `/s/${encodeURIComponent(sessionId)}`
    }
    if (location.pathname === target) return
    // The token rides on every address the app writes, so moving between screens
    // never drops it: an icon added from any of them has to carry it home.
    const address = withToken(target)
    window.history.pushState(null, '', address)
  }, [view, settingsSection, emailRoute, tasksRoute, routinesRoute, workRoute, crewRoute, sessionId])

  /** Bumped per read, so a slower earlier answer cannot overwrite a newer one. */
  const projectsSeq = useRef(0)
  const sessionsSeq = useRef(0)
  const refreshProjects = useCallback(async (): Promise<void> => {
    const mine = ++projectsSeq.current
    try {
      const next = await api<ProjectView[]>('projects')
      if (mine !== projectsSeq.current) return
      setProjects(next)
    } catch (error) {
      if (mine !== projectsSeq.current) return
      setNotice({ text: message(error), error: true })
    }
  }, [])

  useEffect(() => { void refreshProjects() }, [refreshProjects])

  const refreshCrewBots = useCallback(async (): Promise<void> => {
    try {
      const list = await api<CrewBot[]>('crew')
      setCrewBots(list)
    } catch {
      // Crew may be disabled in this runtime.
    }
  }, [])

  useEffect(() => {
    if (crewTick >= 0) void refreshCrewBots()
  }, [refreshCrewBots, crewTick])

  useEffect(() => {
    if (!sessionBot) return
    const live = crewBots.find((bot) => bot.id === sessionBot.id)
    if (!live) return
    setSessionBot((current) =>
      current &&
      current.id === live.id &&
      (current.name !== live.name || current.handle !== live.handle || current.avatar !== live.avatar)
        ? { id: live.id, name: live.name, handle: live.handle, avatar: live.avatar }
        : current,
    )
  }, [crewBots, sessionBot])

  const refreshSessions = useCallback(async (): Promise<void> => {
    const mine = ++sessionsSeq.current
    try {
      const list = await api<SessionSummary[]>('sessions')
      if (mine !== sessionsSeq.current) return
      // The thread on screen is being read: a list that still calls it unread is behind
      // that look, so the mark is not drawn on the session the person is in while the
      // chat is the screen showing.
      setSessions(viewRef.current === 'chat'
        ? list.map((session) => (session.id === sessionIdRef.current ? { ...session, unread: undefined } : session))
        : list)
    }
    catch (error) {
      if (mine === sessionsSeq.current) fail(error)
    }
  }, [fail])

  // Project membership is part of the daemon's session summaries, so refresh both
  // together whenever the registered project list changes.
  const projectIds = projects?.map((item) => item.id).sort().join('\0') ?? null
  useEffect(() => {
    if (projectIds !== null) void refreshSessions()
  }, [projectIds, refreshSessions])

  /**
   * The session is in front of the person — it was opened, something landed in it,
   * or the tab came back. The mark is the daemon's and install-wide, so one look
   * clears it on every surface; this also takes the mark off the list here at once
   * instead of leaving a dot until the next re-read. A tab that is not visible is
   * not a look: a background tab must not clear what the phone is still owed.
   */
  const markSeen = useCallback((id: string): void => {
    if (!id || document.visibilityState !== 'visible') return
    setSessions((current) => current.map((session) =>
      session.id === id && session.unread ? { ...session, unread: undefined } : session))
    // A mark that fails leaves the dot standing; the next re-read tells the truth,
    // and nothing the person typed is at stake.
    void api('session-seen', { id }).catch(() => undefined)
  }, [])

  /**
   * What lands in the open session — the answer, or a delivery — is read only when the
   * chat is the screen showing. Away from it (the folder inspector, Settings, another
   * session) it lands unread, which is the whole point of the mark.
   */
  const markSeenOnChat = useCallback((id: string): void => {
    if (viewRef.current !== 'chat') return
    markSeen(id)
  }, [markSeen])

  useEffect(() => { sessionIdRef.current = sessionId }, [sessionId])
  useEffect(() => { viewRef.current = view }, [view])

  // Coming back to the tab is looking at what is already on it.
  useEffect(() => {
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') markSeen(sessionIdRef.current)
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [markSeen])

  // The budget the request is measured against — the window times the share that
  // makes Milo fold — read once per model. Same rule the core folds by, so the
  // ring fills at the point the oldest turns actually go. A lookup that fails is
  // no meter, not a broken chat, so the failure is quiet.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the model is the trigger, not a value read here — a new model is a new budget
  useEffect(() => {
    let live = true
    void api<{ budget?: number }>('context-budget')
      .then((result) => { if (live) setContextBudget(result.budget ?? null) })
      .catch(() => { if (live) setContextBudget(null) })
    return () => { live = false }
  }, [identity.model])

  // The log itself, searched a beat after typing stops: a word a tidied title
  // dropped is still findable here. Two characters is the shortest worth asking for.
  useEffect(() => {
    const query = search.trim()
    if (query.length < 2) { setHistoryHits(null); return }
    let live = true
    const timer = window.setTimeout(() => {
      void api<{ hits: HistoryHit[] }>('history-search', { query })
        .then((result) => { if (live) setHistoryHits(result.hits) })
        .catch(() => { if (live) setHistoryHits([]) })
    }, 250)
    return () => { live = false; window.clearTimeout(timer) }
  }, [search])

  /** Puts a message's own words back in the composer, to be changed and resent. */
  const editMessage = useCallback((text: string, upToTurn: number): void => {
    editingTurn.current = upToTurn
    composerRef.current?.load(text)
  }, [])

  /**
   * Asks again from an earlier point: the session is rewound in place to the
   * turn before the prompt, and the prompt goes out once the socket reconnects
   * — so the answer is written afresh in the same chat.
   */
  const redo = useCallback(async (text: string, upToTurn: number, mentions?: MessageMentionRef[]): Promise<boolean> => {
    if (!sessionId) return false
    const nextChatId = randomUUID()
    try {
      const res = await api<{ id: string }>('rewind-session', { chatId: nextChatId, sessionId, upToTurn })
      pendingSend.current = { sessionId: res.id, text, mentions }
      socket.close()
      setMessages([])
      setPanel(null)
      setSessionId(res.id)
      setChatId(nextChatId)
      setView('chat')
      return true
    } catch (error) {
      fail(error)
      return false
    }
  }, [sessionId, socket, fail, setView])

  const regenerate = useCallback((text: string, upToTurn: number): void => { void redo(text, upToTurn) }, [redo])

  const handleFrame = useCallback((frame: ServerFrame): void => {
    /**
     * Draws the deltas gathered since the last frame. A token ends the wait the
     * first time it arrives and closes the paragraph the tool line left open, so
     * those two moves happen here, once, when the batch lands.
     */
    const drawDeltas = (flushAll = false): void => {
      drawFrame.current = null
      const buffer = pendingDeltas.current
      if (buffer.size === 0) return
      const reducedMotion = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
      const emitBuffer = new Map<string, PendingDelta[]>()
      const restBuffer = new Map<string, PendingDelta[]>()
      if (flushAll || reducedMotion) {
        for (const [id, batch] of buffer) emitBuffer.set(id, batch)
      } else {
        for (const [id, batch] of buffer) {
          const { emit, rest } = takeSmoothDeltas(batch)
          if (emit.length > 0) emitBuffer.set(id, emit)
          if (rest.length > 0) restBuffer.set(id, rest)
        }
      }
      pendingDeltas.current = restBuffer
      if (emitBuffer.size > 0) {
        setMessages((current) => current.map((message) => {
          const add = emitBuffer.get(message.id)
          if (!add) return message
          return applyDeltas(message, add)
        }))
      }
      if (restBuffer.size > 0 && drawFrame.current === null) {
        drawFrame.current = requestAnimationFrame(() => drawDeltas(false))
      }
    }
    // Anything that is not a token is drawn in order: the text that led to it
    // lands first, so a tool line never overtakes the words before it.
    if (frame.type !== 'ready' && !(frame.type === 'event' && (frame.event.type === 'text-delta' || frame.event.type === 'reasoning-delta'))) {
      if (drawFrame.current !== null) {
        cancelAnimationFrame(drawFrame.current)
        drawFrame.current = null
      }
      drawDeltas(true)
    }

    if (frame.type === 'ready') {
      // A reconnect starts fresh from the server's transcript. Deltas buffered
      // from before the drop would interleave with the new turn, and a busy flag
      // left over from it would keep the controls locked; the server re-sends its
      // own `state` if it is in fact still working.
      if (drawFrame.current !== null) {
        cancelAnimationFrame(drawFrame.current)
        drawFrame.current = null
      }
      pendingDeltas.current = new Map()
      activeBotMessageIds.current.clear()
      setBusy(false)
      setQueued(0)
      setSwitchingSession(false)
      setConnection({ state: 'online' })
      setSessionId(frame.sessionId)
      setPendingPermission(null)
      setSessionBot(frame.bot ?? null)
      // It is on the screen now, wherever it was opened from.
      markSeen(frame.sessionId)
      setThinking(frame.thinking)
      if (frame.effort) setEffort(frame.effort)
      setIdentity({ provider: frame.provider, providerName: frame.providerName, model: frame.model })
      // What the panel was left showing, resolved by the server from the session's
      // own history, so a reload comes back to the same view.
      setPanel(frame.panel ?? null)
      setSessionProject(frame.project ?? null)
      setPlan(frame.plan ?? false)
      // A reload joins the plan where it stands; a new proposal is what earns approval.
      setPlanSince(frame.messages.length)
      setJobs(frame.jobs ?? [])
      // A session opens at its end, where the conversation is — the whole thread
      // is here at once, so there is no "scrolled there" to respect.
      pinToEnd.current = true
      const opened: ChatMessage[] = frame.messages.map((message, index) => ({ ...message, id: `loaded-${index}`, loaded: true }))
      // A turn that is still running: this page was not here for its `turn-start`,
      // and the daemon writes a session a step at a time, so the answer being written
      // is in neither the transcript below nor a frame this page ever saw. The row is
      // opened under the id it is drawn with, and the events it has already said
      // arrive right behind this frame and land in it.
      if (frame.activeTurn) {
        opened.push({ id: frame.activeTurn.id, role: 'assistant', parts: [], at: frame.activeTurn.at, waitPhase: 'waiting-response' })
      }
      setMessages(opened)
      // Words owed to a forked or newly created session go out only once that exact
      // session's socket is ready — never on a stale reconnect of the previous one.
      if (pendingSend.current !== null && pendingSend.current.sessionId === frame.sessionId) {
        const owed = pendingSend.current
        pendingSend.current = null
        sendRef.current(owed.text, owed.mentions)
      }
      return
    }
    if (frame.type === 'history') {
      // The rest of a session too long for the handshake: whole rows, in the order they
      // happened. They go under the running turn's own row when the handshake opened one,
      // so the turn stays at the end where it is being written.
      pinToEnd.current = true
      setMessages((current) => {
        const loaded = current.filter((message) => message.loaded).length
        const rows: ChatMessage[] = frame.messages.map((message, offset) => ({
          ...message,
          id: `loaded-${loaded + offset}`,
          loaded: true,
        }))
        const running = current.findIndex((message) => message.waitPhase !== undefined)
        return running === -1 ? [...current, ...rows] : [...current.slice(0, running), ...rows, ...current.slice(running)]
      })
      // The plan's floor is a count of the thread, and this lengthened it.
      setPlanSince((since) => since + frame.messages.length)
      return
    }
    if (frame.type === 'error') { setNotice({ text: frame.message, error: true }); return }
    // The switch belongs to the session, so a sibling tab moved it too. Turning it
    // off retires the proposal with it; turning it on waits for a turn to propose.
    if (frame.type === 'plan') {
      setPlan(frame.plan)
      if (!frame.plan) setPlanSince(0)
      return
    }
    if (frame.type === 'routines-changed') { setRoutinesTick((current) => current + 1); return }
    if (frame.type === 'crew-changed' || frame.type === 'triggers-changed') { setCrewTick((current) => current + 1); return }
    if (frame.type === 'updates-changed') {
      setUpdateBadge(frame.summary)
      setUpdatesTick((current) => current + 1)
      return
    }
    if (frame.type === 'palette-state') {
      setSharedPalette({ sync: Boolean(frame.sync), palette: resolveColorPaletteId(frame.palette) })
      return
    }
    if (frame.type === 'sessions-changed') { void refreshSessions(); return }
    if (frame.type === 'session-folder') {
      setSessionProject(frame.project)
      void refreshProjects()
      return
    }
    if (frame.type === 'panel') {
      // Milo shows something and the panel opens itself — that is the "here, look
      // at this". A resolved `null` is the model taking it down.
      setPanel(frame.panel)
      if (frame.panel) setPanelOpen(true)
      return
    }
    if (frame.type === 'suggestions') { setIdeas(frame.items); return }
    if (frame.type === 'state') { setBusy(frame.busy); setQueued(frame.queued); return }
    if (frame.type === 'jobs') { setJobs(frame.jobs); return }
    if (frame.type === 'turn-start') {
      activeBotMessageIds.current.delete(frame.id)
      if (frame.requestId && pendingMessagesRef.current.some((item) => item.id === frame.requestId)) {
        try { changePending((items) => items.filter((item) => item.id !== frame.requestId)) }
        catch { setNotice({ text: 'Could not update saved messages on this device.', error: true }) }
        pendingFiles.current.delete(frame.requestId)
      }
      // The wait starts here and the turn says so on screen: the assistant
      // message carries it, so the line appears where the reply will.
      const now = Date.now()
      setMessages((current) => {
        if (current.some((message) => message.id === frame.id)) {
          return current.map((message) =>
            message.id === frame.id
              ? { ...message, parts: [], status: undefined, waitPhase: 'waiting-response', thoughtMs: undefined, hasUnobservedReasoning: undefined }
              : message,
          )
        }
        const user = { id: `user-${frame.id}`, role: 'user' as const, parts: frame.text ? [{ kind: 'text' as const, text: frame.text }] : [], ...(frame.attachments?.length ? { attachments: frame.attachments } : {}), at: now }
        return [...current, user, { id: frame.id, role: 'assistant', parts: [], waitPhase: 'waiting-response', at: now }]
      })
      setBusy(true)
      return
    }
    if (frame.type === 'event') {
      const event = frame.event
      if (event.type === 'bot-start') {
        const currentBot = activeBotMessageIds.current.get(frame.turnId)
        if (!currentBot || !currentBot.hasBot) {
          const botTargetId = currentBot?.messageId ?? frame.turnId
          activeBotMessageIds.current.set(frame.turnId, {
            messageId: botTargetId,
            index: currentBot?.index ?? 1,
            hasBot: true,
            justSteeredText: currentBot?.justSteeredText,
          })
          setMessages((current) =>
            current.map((message) =>
              message.id === botTargetId
                ? { ...message, bot: event.bot, waitPhase: 'waiting-response' }
                : message,
            ),
          )
        } else {
          const nextId = `${frame.turnId}:bot:${currentBot.index}`
          activeBotMessageIds.current.set(frame.turnId, { messageId: nextId, index: currentBot.index + 1, hasBot: true })
          const startedAt = Date.now()
          setMessages((current) => [
            ...current,
            { id: nextId, role: 'assistant', bot: event.bot, parts: [], waitPhase: 'waiting-response', at: startedAt },
          ])
        }
        return
      }
      if (event.type === 'steer') {
        const currentTarget = activeBotMessageIds.current.get(frame.turnId)
        const prevId = currentTarget?.messageId ?? frame.turnId
        if (currentTarget?.justSteeredText === event.text) {
          activeBotMessageIds.current.set(frame.turnId, { ...currentTarget, justSteeredText: undefined })
          setMessages((current) => current.map((message) => message.id === prevId
            ? applyEvent(message, event, frame.says)
            : message))
          return
        }
        const index = currentTarget?.index ?? 1
        const nextId = `${frame.turnId}:steer:${index}`
        activeBotMessageIds.current.set(frame.turnId, {
          messageId: nextId,
          index: index + 1,
          ...(currentTarget?.hasBot ? { hasBot: true } : {}),
          justSteeredText: event.text,
        })
        const now = Date.now()
        setMessages((current) => {
          let bot: BotAuthor | undefined
          const closed = current.map((message) => {
            if (message.id !== prevId) return message
            bot = message.bot
            return {
              ...message,
              waitPhase: undefined,
              thoughtMs: finalizedThoughtMs(message),
              status: undefined,
            }
          })
          return [
            ...closed,
            { id: `user-${frame.turnId}-steer-${index}`, role: 'user', parts: event.text ? [{ kind: 'text', text: event.text }] : [], at: now },
            { id: nextId, role: 'assistant', ...(bot ? { bot } : {}), parts: [], waitPhase: 'waiting-response', at: now },
          ]
        })
        return
      }
      const activeTarget = activeBotMessageIds.current.get(frame.turnId)
      if (activeTarget?.justSteeredText !== undefined && (event.type === 'text-delta' || event.type === 'reasoning-delta' || event.type === 'reasoning-start' || event.type === 'tool-start' || event.type === 'ui')) {
        activeBotMessageIds.current.set(frame.turnId, { ...activeTarget, justSteeredText: undefined })
      }
      const targetId = activeTarget?.messageId ?? frame.turnId
      if (event.type === 'bot-end') {
        setMessages((current) =>
          current.map((message) =>
            message.id === targetId
              ? {
                  ...message,
                  parts: settled(message.parts),
                  waitPhase: undefined,
                  thoughtMs: finalizedThoughtMs(message),
                  ...(event.status === 'error' && event.error ? { error: event.error } : {}),
                }
              : message,
          ),
        )
        return
      }
      if (event.type === 'text-delta' || event.type === 'reasoning-delta') {
        const buffered = pendingDeltas.current.get(targetId) ?? []
        const kind = event.type === 'text-delta' ? 'text' : 'reasoning'
        const replayed = event.type === 'reasoning-delta' ? event.replayed : undefined
        pendingDeltas.current.set(targetId, withDelta(buffered, kind, event.delta, replayed))
        if (drawFrame.current === null) drawFrame.current = requestAnimationFrame(() => drawDeltas(false))
        return
      }
      if (event.type === 'tool-start' && event.name === 'task') {
        window.setTimeout(() => { void refreshCrewBots() }, 250)
      }
      if (event.type === 'tool-end' && event.name === 'task') {
        void refreshCrewBots()
      }
      if (event.type === 'tool-end') {
        setMessages((current) => {
          const hasRunningInTarget = current.some((message) =>
            message.id === targetId &&
            message.parts.some((part) => part.kind === 'tool' && part.tool.state === 'running' && part.tool.name === event.name))
          const toolMessageId = hasRunningInTarget
            ? targetId
            : [...current].reverse().find((message) =>
                (message.id === frame.turnId || message.id.startsWith(`${frame.turnId}:`)) &&
                message.parts.some((part) => part.kind === 'tool' && part.tool.state === 'running' && part.tool.name === event.name))?.id ?? targetId
          return current.map((message) => {
            if (message.id === toolMessageId) return applyEvent(message, event, frame.says)
            if (message.id === targetId) {
              return {
                ...message,
                waitPhase: message.waitPhase === 'thinking' ? 'waiting-response' : (message.waitPhase ?? 'waiting-response'),
              }
            }
            return message
          })
        })
        return
      }
      setMessages((current) => current.map((message) => message.id === targetId
        ? applyEvent(message, event, frame.says)
        : message))
      return
    }
    if (frame.type === 'permission') { setPendingPermission(frame); return }
    if (frame.type === 'permission-result') { setPendingPermission((current) => current?.id === frame.id ? null : current); return }
    if (frame.type === 'turn-end') {
      const targetId = activeBotMessageIds.current.get(frame.id)?.messageId ?? frame.id
      activeBotMessageIds.current.delete(frame.id)
      setMessages((current) => current.map((message) => message.id === frame.id || message.id.startsWith(`${frame.id}:`) || message.id === targetId
        ? {
            ...message,
            parts: settled(message.parts),
            waitPhase: undefined,
            thoughtMs: finalizedThoughtMs(message),
            ...(message.id === targetId && frame.raw ? { raw: frame.raw } : {}),
            ...(message.id === targetId && frame.rawNoOutput ? { rawNoOutput: frame.rawNoOutput } : {}),
            ...(message.id === targetId && frame.sources ? { sources: frame.sources } : {}),
            ...(message.id === targetId && frame.says ? { status: frame.says } : {}),
          }
        : message))
      setPendingPermission(null)
      setTurnEnds((current) => current + 1)
      // The turn ran with this tab open, so its answer is being read — but only if the
      // chat is still the screen showing: leaving it mid-turn is what makes the answer
      // unread. The daemon has not marked the end of a web turn for that reason.
      markSeenOnChat(sessionIdRef.current)
      void refreshSessions()
      return
    }
    if (frame.type === 'command-result') {
      if (frame.sessionId) {
        if (frame.sessionId !== sessionIdRef.current) setSessionBot(frame.bot ?? null)
        setSessionId(frame.sessionId)
      }
      // A delivery lands in the chat that is open — a routine's answer, a finished
      // job's notice — and it is in front of the person only while that chat is showing.
      markSeenOnChat(frame.sessionId || sessionIdRef.current)
      // Actions and rich cards (e.g. /sessions pagination) are ephemeral in-memory UI
      // controls received over websocket; they re-render or re-issue commands when clicked.
      if (frame.messageId) {
        setMessages((current) => {
          const exists = current.some((msg) => msg.id === frame.messageId)
          if (exists) {
            return current.map((msg) => msg.id === frame.messageId ? {
              ...msg,
              parts: [{ kind: 'text', text: frame.markdown ?? frame.reply }],
              ...(frame.attachments?.length ? { attachments: frame.attachments } : {}),
              actions: frame.actions?.length ? frame.actions : undefined,
              cards: frame.cards?.length ? frame.cards : undefined,
            } : msg)
          }
          return [...current, {
            id: randomUUID(),
            role: 'assistant',
            parts: [{ kind: 'text', text: frame.markdown ?? frame.reply }],
            at: Date.now(),
            ...(frame.attachments?.length ? { attachments: frame.attachments } : {}),
            ...(frame.actions?.length ? { actions: frame.actions } : {}),
            ...(frame.cards?.length ? { cards: frame.cards } : {}),
          }]
        })
      } else {
        setMessages((current) => [...current, {
          id: randomUUID(),
          role: 'assistant',
          parts: [{ kind: 'text', text: frame.markdown ?? frame.reply }],
          at: Date.now(),
          ...(frame.attachments?.length ? { attachments: frame.attachments } : {}),
          ...(frame.actions?.length ? { actions: frame.actions } : {}),
          ...(frame.cards?.length ? { cards: frame.cards } : {}),
          // A routine's delivery is signed by the card, not drawn as an answer.
          ...(frame.routine ? { routine: frame.routine } : {}),
        }])
      }
      void refreshSessions()
    }
  }, [refreshSessions, markSeen, markSeenOnChat, changePending, refreshProjects, refreshCrewBots])

  const newChat = useCallback(async (
    context: NewSessionContext = {},
  ): Promise<boolean> => {
    const nextChatId = randomUUID()
    try {
      const session = await api<{ id: string }>('new-session', {
        chatId: nextChatId,
        ...(context.project ? { project: context.project } : {}),
        ...(context.botId ? { botId: context.botId } : {}),
        ...(context.plan ? { plan: true } : {}),
      })
      editingTurn.current = null
      pendingSend.current = context.firstMessage
        ? { sessionId: session.id, text: context.firstMessage }
        : null
      const targetBot = context.botId ? crewBots.find((entry) => entry.id === context.botId) : undefined
      socket.close()
      activeBotMessageIds.current.clear()
      sessionSwitchEpoch.current += 1
      setSwitchingSession(false)
      setMessages([])
      setPanel(null)
      setPlan(false)
      setSessionProject(context.project ? ((projects ?? []).find((p) => p.id === context.project) ?? null) : null)
      setSessionBot(targetBot ? { id: targetBot.id, name: targetBot.name, handle: targetBot.handle, avatar: targetBot.avatar } : null)
      setSessionId(session.id)
      if (context.force) {
        setSettingsDirty(false)
        setViewRaw('chat')
      } else {
        setView('chat')
      }
      setSidebarOpen(false)
      setChatId(nextChatId)
      composerRef.current?.focus()
      setComposerFocus((current) => current + 1)
      return true
    } catch (error) {
      if (context.onError) context.onError(error)
      else fail(error)
      return false
    }
  }, [socket, fail, setView, projects, crewBots])

  const newSessionHere = useCallback((): Promise<boolean> => newChat(), [newChat])

  useLayoutEffect(() => {
    if (view !== 'chat') return
    const container = threadScroller()
    if (!container) return
    // The empty state is a screen of its own: it stays at the top, so the hero
    // is never half-scrolled out of view when it is only slightly too tall.
    if (messages.length === 0) {
      container.scrollTop = 0
      lastScrollTop.current = 0
      stickToEnd.current = true
      return
    }
    // A session that just opened has no scroll position to respect: it lands at
    // its end, in one go, rather than at the top of however long it has grown.
    if (pinToEnd.current) {
      pinToEnd.current = false
      stickToEnd.current = true
      scrollThreadToEnd(container)
      setAtEnd(true)
      return
    }
    // Reading back through the thread is respected: a turn that arrives while the
    // person is up there does not yank them down. Sending is the exception, since
    // the message they just wrote is the thing they are looking for.
    if (stickToEnd.current || followSend.current) {
      followSend.current = false
      stickToEnd.current = true
      scrollThreadToEnd(container)
      setAtEnd(true)
    }
  }, [messages, view, threadScroller, scrollThreadToEnd])

  useEffect(() => {
    if (!pendingPermission) return
    const delay = pendingPermission.expiresAt - Date.now()
    if (delay <= 0) {
      setPendingPermission((current) => current?.id === pendingPermission.id ? null : current)
      return
    }
    const timer = window.setTimeout(() => {
      setPendingPermission((current) => current?.id === pendingPermission.id ? null : current)
    }, delay)
    return () => window.clearTimeout(timer)
  }, [pendingPermission])

  /**
   * The thread stays pinned to its own end. The effect above only runs when the
   * messages change, and the height of the box or its inner thread changes after
   * that — tool rows settling, previews loading, the keyboard settling, or the
   * composer growing — which is what left new output below the fold.
   */
  const threadEmpty = messages.length === 0
  useLayoutEffect(() => {
    if (view !== 'chat') return
    const container = threadScroller()
    if (!container) return
    const inner = threadEmpty ? null : messagesRef.current?.firstElementChild ?? null
    const observer = new ResizeObserver(() => {
      if (stickToEnd.current || followSend.current) {
        followSend.current = false
        scrollThreadToEnd(container)
        setAtEnd(true)
      }
    })
    observer.observe(container)
    if (inner && inner !== container) observer.observe(inner)
    return () => observer.disconnect()
  }, [threadScroller, scrollThreadToEnd, view, threadEmpty])

  /**
   * How tall the composer is, for the thread to keep clear of it. A phone pins the
   * dock to the visible area (see `styles.css`), out of the page's flow, so the
   * room it used to hold by sitting in that flow is reserved here instead — and the
   * last message still reaches above the composer rather than behind it. It follows
   * the dock's own height, which grows with what is typed and with what the thread
   * is waiting on.
   */
  useEffect(() => {
    const el = composerDockRef.current
    if (!phone || view !== 'chat' || !el) return
    const root = document.documentElement
    const measure = (): void => { root.style.setProperty('--composer-height', `${el.offsetHeight}px`) }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => {
      observer.disconnect()
      root.style.removeProperty('--composer-height')
    }
  }, [phone, view])

  useEffect(() => () => {
    if (drawFrame.current !== null) cancelAnimationFrame(drawFrame.current)
  }, [])

  useEffect(() => {
    const unsubscribe = socket.subscribe(handleFrame)
    // A refusal never resolves on its own, so it is said once, in full, where the
    // person is looking — the chip that stays on screen keeps only the short form.
    const unsubscribeStatus = socket.subscribeStatus((status) => {
      setConnection(status)
      if (status.state === 'refused') setNotice({ text: status.reason ?? 'Milo refused this page.', error: true })
    })
    // This page can draw a generated interface; whether one is drawn at all is the
    // `display.genui` setting, which the turn reads — so the capability is said here
    // and the preference is Milo's.
    socket.connect(chatId, true)
    void refreshSessions()
    return () => { unsubscribe(); unsubscribeStatus(); socket.close() }
  }, [chatId, socket, handleFrame, refreshSessions])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSidebarOpen(false)
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        void newSessionHere()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [newSessionHere])

  /**
   * The drawer's own gestures, one for each direction: a rightward swipe that
   * starts on the left half opens it, and a leftward swipe across the chat closes
   * it again, the way every other panel on the phone works. The listeners stay
   * passive, so a swipe in the page still scrolls it.
   */
  useEffect(() => {
    const narrow = window.matchMedia('(max-width: 900px)')
    const OPEN_AT = 88
    const CLOSE_AT = 64
    let from: { x: number; y: number } | null = null

    const start = (event: TouchEvent) => {
      if (!narrow.matches || event.touches.length !== 1) return
      const touch = event.touches[0]
      // Opening begins anywhere on the left half; closing begins anywhere on the revealed chat.
      const wanted = sidebarOpen ? true : touch.clientX <= window.innerWidth / 2
      from = wanted ? { x: touch.clientX, y: touch.clientY } : null
    }
    const move = (event: TouchEvent) => {
      if (!from || event.touches.length !== 1) return
      const touch = event.touches[0]
      const dx = touch.clientX - from.x
      const dy = touch.clientY - from.y
      // A mostly vertical drag is a scroll, so this was never the gesture.
      if (Math.abs(dy) > Math.abs(dx)) { from = null; return }
      if (sidebarOpen ? dx <= -CLOSE_AT : dx >= OPEN_AT) {
        from = null
        setSidebarOpen(!sidebarOpen)
      }
    }
    const end = () => { from = null }

    window.addEventListener('touchstart', start, { passive: true })
    window.addEventListener('touchmove', move, { passive: true })
    window.addEventListener('touchend', end, { passive: true })
    window.addEventListener('touchcancel', end, { passive: true })
    return () => {
      window.removeEventListener('touchstart', start)
      window.removeEventListener('touchmove', move)
      window.removeEventListener('touchend', end)
      window.removeEventListener('touchcancel', end)
    }
  }, [sidebarOpen])

  /**
   * A turn in the conversation this browser is in. `target` is how the routines
   * screen pins the destination a routine it asks for is made for, when that is
   * not this chat — the sentence then does not have to say it.
   */
  const send = useCallback(async (text: string, intent: 'queue' | 'steer' = 'queue', files?: File[], target?: SendTarget, mentions?: MessageMentionRef[]): Promise<boolean> => {
    const sendingChat = chatId
    // An edit is a redo from the turn it was made on: the words go again with the
    // session forked to before them, rather than a second copy piling on top.
    if (editingTurn.current !== null && !files?.length) {
      const upToTurn = editingTurn.current
      const sent = await redo(text, upToTurn, mentions)
      if (sent) editingTurn.current = null
      return sent
    }
    editingTurn.current = null
    const requestId = randomUUID()
    if (!sessionId) {
      fail(new Error('Wait for the session to finish opening.'))
      return false
    }
    const session = sessionId
    try {
      changePending((items) => [...items, { id: requestId, session, text, fileNames: files?.map((file) => file.name) ?? [], at: Date.now(), state: 'sending' }])
      if (files?.length) pendingFiles.current.set(requestId, files)
    } catch {
      fail(new Error('The message could not be saved on this device.'))
      return false
    }
    const previous = sendTails.current.get(session) ?? Promise.resolve()
    const next = previous.then(async () => {
    try {
      const uploadIds = files?.length ? await Promise.all(files.map(uploadFile)) : []
      followSend.current = true
      if (text.startsWith('/') && !uploadIds.length) {
        await socket.sendConfirmed(sendingChat, { type: 'command', text }, requestId)
        changePending((items) => items.filter((item) => item.id !== requestId))
        if (sessionIdRef.current === session) setMessages((current) => [...current, { id: `user-${randomUUID()}`, role: 'user', parts: [{ kind: 'text', text }], at: Date.now() }])
      } else {
        const steered = await socket.sendConfirmed(sendingChat, { type: 'send', text, intent, ...(target ? { target } : {}), ...(uploadIds.length ? { uploadIds } : {}), ...(mentions?.length ? { mentions } : {}) }, requestId)
        if (steered) {
          changePending((items) => items.filter((item) => item.id !== requestId))
        } else changePending((items) => items.map((item) => item.id === requestId ? { ...item, state: 'queued' } : item))
      }
      setNotice(null)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      try { changePending((items) => items.map((item) => item.id === requestId ? { ...item, state: 'failed', detail } : item)) }
      catch { fail(error) }
    }
    })
    sendTails.current.set(session, next)
    void next.finally(() => { if (sendTails.current.get(session) === next) sendTails.current.delete(session) })
    return true
  }, [socket, fail, redo, chatId, sessionId, changePending])

  useEffect(() => { sendRef.current = (text, mentions) => void send(text, 'queue', undefined, undefined, mentions) }, [send])

  /**
   * A routine asked for from the routines screen: always its own turn, and the
   * destination that screen named travels with it, so the sentence does not have
   * to spell it out.
   */
  function askRoutine(text: string, target?: SendTarget): void {
    void send(text, 'queue', undefined, target)
  }

  /** Sends a WebSocket frame safely, turning a disconnected socket into a visible notice. */
  const sendSocket = useCallback((frame: ClientFrame): void => {
    try { socket.send(frame) } catch (error) { fail(error) }
  }, [socket, fail])

  /** The answer to a permission prompt, wherever on screen it is drawn. */
  function decide(action: 'allow' | 'always' | 'deny'): void {
    if (!pendingPermission) return
    sendSocket({ type: 'control', action, id: pendingPermission.id })
  }

  const openSession = useCallback(async (id: string): Promise<void> => {
    if (id === sessionId && !switchingSession) {
      setView('chat')
      setSidebarOpen(false)
      return
    }
    const epoch = ++sessionSwitchEpoch.current
    editingTurn.current = null
    const nextChatId = randomUUID()
    socket.close()
    activeBotMessageIds.current.clear()
    setSwitchingSession(true)
    setMessages([])
    setPanel(null)
    setSessionBot(null)
    setSessionProject(null)
    setPlan(false)
    setBusy(false)
    setQueued(0)
    setJobs([])
    setIdeas(null)
    setSessionId(id)
    setView('chat')
    setSidebarOpen(false)
    try {
      await api('resume-session', { chatId: nextChatId, id })
      if (epoch !== sessionSwitchEpoch.current) return
      setChatId(nextChatId)
    } catch (error) {
      if (epoch !== sessionSwitchEpoch.current) return
      setSwitchingSession(false)
      fail(error)
    }
  }, [sessionId, switchingSession, socket, fail, setView])

  /**
   * A link that names a session — `<url>/?open=<id>` — opens it. The spotlight's
   * "continue in Milo" is the reason: the popup forks what was asked there and hands
   * the fork over by its id. Read once, then taken out of the address bar so a reload
   * leaves the session instead of resuming it again.
   */
  const openedLink = useRef(false)
  useEffect(() => {
    if (openedLink.current) return
    openedLink.current = true
    const wantedFromPath = pendingSessionPath.current
    if (wantedFromPath) {
      void openSession(wantedFromPath).finally(() => { pendingSessionPath.current = null })
      return
    }
    const wanted = new URLSearchParams(location.search).get('open')
    if (wanted === null) return
    window.history.replaceState(null, '', withToken('/'))
    if (/^[a-z]+-[a-z]+-\d{1,3}$/.test(wanted)) void openSession(wanted)
    else setNotice({ text: 'That link does not name a session.', error: true })
  }, [openSession])

  useEffect(() => {
    const fromPath = (): void => {
      const nextView = viewFromPath(location.pathname)
      setViewRaw(nextView)
      setSettingsSection(settingsSectionFromPath(location.pathname))
      setEmailRoute(emailRouteFromPath(location.pathname))
      setTasksRoute(tasksRouteFromPath(location.pathname))
      setRoutinesRoute(routinesRouteFromPath(location.pathname))
      setWorkRoute(workRouteFromPath(location.pathname))
      setCrewRoute(crewRouteFromPath(location.pathname))
      if (nextView === 'chat') {
        const pathSession = chatSessionFromPath(location.pathname)
        if (pathSession && pathSession !== sessionIdRef.current) {
          void openSession(pathSession)
        }
      }
    }
    window.addEventListener('popstate', fromPath)
    return () => window.removeEventListener('popstate', fromPath)
  }, [openSession])

  const currentSession = sessions.find((session) => session.id === sessionId)
  const forkSession = useCallback(async (upToTurn: number): Promise<void> => {
    if (!sessionId) return
    editingTurn.current = null
    const nextChatId = randomUUID()
    composerRef.current?.focus()
    setComposerFocus((current) => current + 1)
    try {
      const res = await api<{ id: string }>('fork-session', {
        chatId: nextChatId,
        sessionId,
        upToTurn,
      })
      socket.close()
      setMessages([])
      setPanel(null)
      setSessionId(res.id)
      setChatId(nextChatId)
      setView('chat')
      setSidebarOpen(false)
      setNotice({ text: 'Branched into a new session.', error: false })
    } catch (error) { fail(error) }
  }, [sessionId, socket, fail, setView])

  const handleAction = useCallback((actionId: string, messageId?: string) => {
    if (actionId.startsWith('resume:')) {
      void openSession(actionId.slice('resume:'.length))
      return
    }
    try {
      socket.send({ type: 'action', actionId, ...(messageId ? { messageId } : {}) })
    } catch (error) {
      fail(error)
    }
  }, [openSession, socket, fail])

  /** Pointer and keys the person sends into the live browser panel. */
  const panelInput = useCallback((input: PanelInput): void => {
    try { socket.send({ type: 'panel-input', input }) } catch (error) { fail(error) }
  }, [socket, fail])

  /**
   * The strip is the person's own move. Bringing a tab forward shows at once and
   * tells the server, so the click is never waiting on the round trip; a tab
   * closed waits for the server's view, because guessing wrong would put a tab
   * back that is not there.
   */
  const activateTab = useCallback((key: string): void => {
    setPanel((current) => {
      if (!current) return current
      const index = current.tabs.findIndex((tab) => tab.key === key)
      return index < 0 ? current : { ...current, active: index }
    })
    try { socket.send({ type: 'panel-activate', key }) } catch (error) { fail(error) }
  }, [socket, fail])

  const closeTab = useCallback((key: string): void => {
    try { socket.send({ type: 'panel-close', key }) } catch (error) { fail(error) }
  }, [socket, fail])
  useEffect(() => {
    const count = panel?.tabs.length ?? 0
    if (count > panelTabCount.current && !panelOpen) setPanelNew(true)
    panelTabCount.current = count
  }, [panel, panelOpen])
  useEffect(() => {
    if (panelOpen) setPanelNew(false)
  }, [panelOpen])

  /**
   * Folding or unfolding the panel, and remembering it: the one thing about the
   * panel that outlives the page. Written here and nowhere else, so a `panel` call
   * revealing the panel never comes to read as the person's own preference.
   */
  const setPanelVisible = useCallback((open: boolean): void => {
    try { localStorage.setItem('milo-panel', open ? 'open' : 'closed') } catch { /* private browsing */ }
    setPanelOpen(open)
  }, [])

  function handleSessionChange(id: string): void {
    editingTurn.current = null
    setSessionId(id)
    socket.close()
    setMessages([])
    // The tabs belong to the session that opened them, so the old strip is dropped
    // now rather than shown against the new session until its ready frame lands.
    setPanel(null)
    // This page can draw a generated interface; whether one is drawn at all is the
    // `display.genui` setting, which the turn reads — so the capability is said here
    // and the preference is Milo's.
    socket.connect(chatId, true)
    setView('chat')
  }

  /** Leaving the settings, which asks first when edits would be thrown away. */
  const leaveSettings = useCallback((): void => {
    if (settingsDirty) {
      void discardSettings().then((ok) => {
        if (!ok) return
        setViewRaw('chat')
        setSidebarOpen(false)
      })
      return
    }
    setViewRaw('chat')
    setSidebarOpen(false)
  }, [settingsDirty, discardSettings])

  const noteDirty = useCallback((dirty: boolean): void => { setSettingsDirty(dirty) }, [])

  const startSessionFromSettings = useCallback(async (
    firstMessage: string,
  ): Promise<{ ok: true } | { ok: false; error?: string }> => {
    if (view === 'settings' && settingsDirty && !(await discardSettings())) {
      return { ok: false }
    }
    let failure: string | undefined
    const ok = await newChat({
      firstMessage,
      force: true,
      onError: (err) => { failure = message(err) },
    })
    return ok ? { ok: true } : { ok: false, error: failure }
  }, [view, settingsDirty, newChat, discardSettings])

  async function exportSession(id = sessionId, report: Report = setNotice): Promise<void> {
    if (!id) return
    try {
      const result = await api<{ path: string } | null>('export', { id, format: 'md' })
      report(result
        ? { text: `Exported to ${result.path}`, error: false }
        : { text: 'Nothing to export yet — this session has no log.', error: true })
    } catch (error) { fail(error, report) }
  }

  async function deleteSession(id: string, report: Report = setNotice): Promise<void> {
    const label = sessions.find((s) => s.id === id)?.label ?? 'this Session'
    if (!(await confirm({
      title: 'Delete session?',
      message: `Delete "${label}" permanently? The history log keeps its record, but it disappears from the Session list.`,
      confirmLabel: 'Delete',
      tone: 'danger',
    }))) return
    try {
      if (id === sessionId) {
        // Move off the session first — and only delete it if that worked. Ending
        // up on a session the delete removed is worse than not deleting at all.
        if (!(await newChat())) return
      }
      await api('session-delete', { id })
      setSessions((current) => current.filter((s) => s.id !== id))
      report({ text: 'Session deleted.', error: false })
    } catch (error) { fail(error, report) }
  }

  async function renameSession(id: string, title: string, report: Report = setNotice): Promise<void> {
    try {
      await api('session-rename', { id, title })
      setSessions((current) => current.map((s) => s.id === id ? { ...s, title: title.trim() || undefined } : s))
      report({ text: 'Session renamed.', error: false })
    } catch (error) { fail(error, report) }
  }

  /**
   * The id the session goes by on the machine hosting Milo — the handle to name it
   * from a shell or hand to another surface. The same notice the row's other actions
   * raise, so a copy the browser refused says so rather than leaving the reader
   * believing the id is on the clipboard when it never landed.
   */
  function copySessionId(id: string, report: Report = setNotice): void {
    void copyText(id).then((copied) => {
      report(copied
        ? { text: 'Session ID copied.', error: false }
        : { text: 'Could not copy the session ID.', error: true })
    })
  }

  /**
   * Setting the pair, the same act the settings screen calls `pickModel`: a model
   * taken from another provider's list moves the provider with it, because the
   * choice is the model and it fixes the pair at once. In that order, so the model
   * being set belongs to the provider being set. One write, one notice, one
   * failure — the two calls are one act, and firing them side by side would let
   * `set-provider` land last and overwrite the model with that provider's default.
   */
  const pickModel = useCallback(async (model: string, provider: string): Promise<void> => {
    try {
      let next = identity
      if (provider !== identity.provider) {
        const moved = await api<{ provider: string; providerName: string; model: string }>('set-provider', { provider })
        next = { provider: moved.provider, providerName: moved.providerName, model: moved.model }
      }
      const result = await api<{ model: string }>('set-model', { model })
      setIdentity({ ...next, model: result.model })
      setNotice(null)
    } catch (error) { fail(error) }
  }, [identity, fail])

  const changeEffort = useCallback(async (next: 'low' | 'medium' | 'high'): Promise<void> => {
    try {
      setEffort(next)
      await api('set-effort', { effort: next })
      setNotice(null)
    } catch (error) { fail(error) }
  }, [fail])

  const chatList = chatSessions(sessions, search)
  const sessionGroups = groupSessions(chatList)
  const suggestions = useMemo(
    () => buildSuggestions({ sessions: chatSessions(sessions), ideas, currentId: sessionId }),
    [sessions, ideas, sessionId],
  )
  // The size of what the model last read is the size of the conversation, which is
  // what the meter measures against the window.
  const contextUsed = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const tokens = messages[index]!.tokens
      if (tokens) return tokens.input
    }
    return 0
  }, [messages])

  /**
   * Whether there is a plan to approve: the plan turn has answered with prose and
   * is not still working. The button waits for that rather than sending an approval
   * into a turn that has not proposed anything yet.
   */
  const lastMessage = messages[messages.length - 1]
  const planReady =
    plan &&
    !busy &&
    messages.length > planSince &&
    lastMessage?.role === 'assistant' &&
    lastMessage.parts.some((part) => part.kind === 'text' && part.text.trim() !== '')

  /** The main chat's thread: prose, tools, the plan and anything the model drew. */
  const thread = <>
    <MessageList messages={[...messages, ...pendingMessages.filter((item) => item.session === (sessionId || chatId)).map((item): ChatMessage => {
      const files = pendingFiles.current.get(item.id)
      const localImages = files?.filter((file) => isImage(file.type))
      const names = files ? files.filter((file) => !isImage(file.type)).map((file) => file.name) : item.fileNames
      const text = [item.text, names.length ? `Attached: ${names.join(', ')}` : ''].filter(Boolean).join('\n')
      return {
        id: item.id, role: 'user', at: item.at,
        parts: text ? [{ kind: 'text', text }] : [],
        localImages,
        delivery: { state: item.state, detail: item.detail },
      }
    })]} thinking={thinking} busy={busy} onPrompt={send} onAction={handleAction} onFork={forkSession} onQuote={quoteIntoComposer} onEdit={editMessage} onRegenerate={regenerate} onRestorePending={(id) => {
      const item = pendingMessagesRef.current.find((entry) => entry.id === id)
      if (!item || !composerRef.current?.restore(item.text, pendingFiles.current.get(id) ?? [])) return
      try { changePending((items) => items.filter((entry) => entry.id !== id)); pendingFiles.current.delete(id) } catch (error) { fail(error) }
    }} onDismissPending={(id) => { try { changePending((items) => items.filter((item) => item.id !== id)); pendingFiles.current.delete(id) } catch (error) { fail(error) } }} suggestions={suggestions} sessionBot={sessionBot} crewBots={crewBots} sessionId={sessionId || undefined} switchingSession={switchingSession} />
  </>

  const workProject = (workRoute ? projects?.find((p) => p.id === workRoute) : null) ?? sessionProject ?? projects?.[0] ?? null
  const projectNameById = useMemo(() => new Map((projects ?? []).map((p) => [p.id, p.name])), [projects])
  const chooseSessionFolder = useCallback(async (path: string | null): Promise<void> => {
    if (!sessionId) throw new Error('Wait for the session to finish opening.')
    await api('session-folder', { id: sessionId, path })
    await refreshProjects()
  }, [sessionId, refreshProjects])

  return <div className={`app-shell ${sidebarOpen ? 'drawer-open' : ''} ${sidebarCollapsed ? 'sidebar-collapsed' : ''} ${view === 'chat' && panelOpen && panel && panel.tabs.length > 0 ? 'panel-open' : ''}`}>
    {sidebarOpen && <button className="sidebar-scrim" type="button" aria-label="Close menu" onClick={() => setSidebarOpen(false)} />}
    <aside className="sidebar" aria-label="Main navigation" inert={(phone && !sidebarOpen) || (!phone && sidebarCollapsed) ? true : undefined} aria-hidden={(phone && !sidebarOpen) || (!phone && sidebarCollapsed) ? true : undefined}>
      <div className="sidebar-chat-nav">
        <div className="brand-row"><button ref={paletteMenuTriggerRef} className="brand-mark-button" type="button" aria-label="Choose colour palette" aria-expanded={paletteMenuOpen} onClick={() => { if (paletteMenuOpen) closePaletteMenu(); else { setPaletteMenuClosing(false); setPaletteMenuOpen(true) } }}><MiloMark size={30} className="brand-mark" /></button><span className="brand-name" translate="no">Milo</span><button className="sidebar-toggle" type="button" aria-label={sidebarCollapsed ? 'Show sidebar' : 'Hide sidebar'} title={sidebarCollapsed ? 'Show sidebar' : 'Hide sidebar'} aria-pressed={sidebarCollapsed} onClick={() => setSidebarCollapsed((collapsed) => !collapsed)}><Icon name="panel-left" size={17} /></button>
          {(paletteMenuOpen || paletteMenuClosing) && <div ref={paletteMenuRef} className={`brand-palette-menu ${paletteMenuClosing && !paletteMenuOpen ? 'closing' : ''}`} role="menu" aria-label="Colour palette" onAnimationEnd={(event) => { if (event.currentTarget === event.target && !paletteMenuOpen) setPaletteMenuClosing(false) }}>{COLOR_PALETTE_PRESETS.map((option) => <button key={option.id} type="button" role="menuitemradio" aria-checked={effectivePalette === option.id} className={`brand-palette-option ${effectivePalette === option.id ? 'active' : ''}`} onClick={() => { closePaletteMenu(); void changePalette(option.id).catch((error: unknown) => setNotice({ text: error instanceof Error ? error.message : 'Could not change colour palette.', error: true })) }}><MiloMark palette={option.id} size={20} /><span className="brand-palette-label">{option.label}{option.id === 'peach' && <span className="brand-palette-default">Default</span>}</span>{effectivePalette === option.id && <Icon name="check" size={14} />}</button>)}</div>}
        </div>
        {/* The sidebar's one action row, under the brand: start a session, or find one.
            The search folds behind its icon until asked for, taking the row whole. */}
        <div className="sidebar-actions">
          <div className={`sidebar-search ${searchOpen ? 'open' : ''}`}>
            <Icon name="search" size={16} />
            <input ref={searchRef} aria-label="Search sessions" placeholder="Search sessions" value={search} onChange={(event) => setSearch(event.target.value)} />
            <button className="sidebar-search-close" type="button" aria-label="Close search" onClick={closeSearch}><Icon name="x" size={15} /></button>
          </div>
          <button className={`new-chat ${searchOpen ? 'is-hidden' : ''}`} type="button" title="New session (⌘K)" aria-label="New session" onClick={() => void newChat()}><Icon name="plus" size={18} /><span className="new-chat-label">New session</span></button>
          <button className="sidebar-search-toggle" type="button" title="Search sessions" aria-label="Search sessions" aria-expanded={searchOpen} onClick={() => setSearchOpen((open) => !open)}><Icon name="search" size={18} /></button>
        </div>
        <div className="sidebar-pad">
          <button className={`sidebar-tab ${view === 'chat' ? 'active' : ''}`} type="button" aria-current={view === 'chat' ? 'page' : undefined} onClick={() => { setView('chat'); setSidebarOpen(false) }}><Icon name="chat" size={18} /><span>Chat</span></button>
          <button className={`sidebar-tab ${view === 'analytics' ? 'active' : ''}`} type="button" aria-current={view === 'analytics' ? 'page' : undefined} onClick={() => { setAnalyticsSession(null); setView(view === 'analytics' ? 'chat' : 'analytics'); setSidebarOpen(false) }}><Icon name="chart" size={18} /><span>Analytics</span></button>
          <button className={`sidebar-tab ${view === 'crew' ? 'active' : ''}`} type="button" aria-current={view === 'crew' ? 'page' : undefined} onClick={() => { setView(view === 'crew' ? 'chat' : 'crew'); setSidebarOpen(false) }}><Icon name="crew" size={18} /><span>Crew</span></button>
          <button className={`sidebar-tab ${view === 'routines' ? 'active' : ''}`} type="button" aria-current={view === 'routines' ? 'page' : undefined} onClick={() => { setView(view === 'routines' ? 'chat' : 'routines'); setSidebarOpen(false) }}><Icon name="repeat" size={18} /><span>Routines</span></button>
          <button className={`sidebar-tab ${view === 'tasks' ? 'active' : ''}`} type="button" aria-current={view === 'tasks' ? 'page' : undefined} onClick={() => { setView(view === 'tasks' ? 'chat' : 'tasks'); setSidebarOpen(false) }}><Icon name="list-check" size={18} /><span>Task lists</span></button>
          <button className={`sidebar-tab ${view === 'email' ? 'active' : ''}`} type="button" aria-current={view === 'email' ? 'page' : undefined} onClick={() => { setEmailRoute(null); setView(view === 'email' ? 'chat' : 'email'); setSidebarOpen(false) }}><Icon name="mail" size={18} /><span>Email</span>{mailUnread !== null && mailUnread.count > 0 && <span className="sidebar-badge">{mailUnread.more ? `${mailUnread.count}+` : mailUnread.count}</span>}</button>
        </div>
        <div className="session-region">
          <nav className="session-list" aria-label="Sessions">
            {historyHits && historyHits.length > 0 && <div className="history-hits">
              <div className="section-label">In past turns</div>
              {historyHits.map((hit) => <button className="history-hit" key={`${hit.session}-${hit.at}-${hit.text.slice(0, 32)}`} type="button" title={hit.session} onClick={() => void openSession(hit.session)}>
                <span className="history-hit-text">{hit.text || `${hit.kind} turn`}</span>
                <span className="history-hit-where">{hit.kind} · {hit.session}</span>
              </button>)}
            </div>}
            {sessionGroups.map((group) => <div className="session-group" key={group.label}><div className="section-label">{group.label}</div>{group.sessions.map((session) => <SessionRow key={session.id} session={session} projectName={session.project ? projectNameById.get(session.project) : undefined} active={session.id === sessionId} onClick={() => void openSession(session.id)} onRename={renameSession} onTraces={(id) => { setAnalyticsSession({ id, label: session.label }); setView('analytics'); setSidebarOpen(false) }} onExport={exportSession} onCopy={copySessionId} onDelete={deleteSession} />)}</div>)}
            {chatList.length === 0 && <p className="list-empty">{search ? 'No sessions found.' : 'Your saved sessions show up here.'}</p>}
          </nav>
        </div>
        <div className="sidebar-foot">
          <button className={`sidebar-tab ${view === 'settings' ? 'active' : ''}`} type="button" onClick={() => { if (view === 'settings') { leaveSettings(); return } setSettingsSection(null); setView('settings'); setSidebarOpen(false) }}>
            <Icon name="settings" size={18} />
            <span>Settings</span>
            {updateBadge?.active
              ? <span className="settings-index-update-dot is-running sidebar-update-dot" title="Update in progress" />
              : updateBadge && updateBadge.incoming > 0
                ? <span className="sidebar-badge is-update" title={`${updateBadge.incoming} update${updateBadge.incoming === 1 ? '' : 's'} available`}>{formatUpdateCount(updateBadge.incoming)}</span>
                : null}
          </button>
        </div>
      </div>
    </aside>

    <main className={`main ${view === 'settings' ? 'in-settings' : ''} ${view !== 'chat' ? 'in-workspace' : ''}`}>
      <header className="topbar">
        <button className="mobile-menu" type="button" aria-label="Open menu" onClick={() => setSidebarOpen(true)}><Icon name="menu" /></button>
        <button className="sidebar-expand" type="button" aria-label="Show sidebar" title="Show sidebar" onClick={() => setSidebarCollapsed(false)}><Icon name="panel-left" size={17} /></button>
        <div className="topbar-title">{view === 'chat' && <>
          {messages.length > 0 && <h1>{currentSession ? currentSession.label : 'New session'}</h1>}
          {sessionBot && (
            <span className="topbar-bot" title={sessionBot.handle ? `@${sessionBot.handle}` : sessionBot.name}>
              <BotAvatar avatar={botAvatarOf(sessionBot)} size={24} />
              <span className="topbar-bot-name">{sessionBot.name}</span>
            </span>
          )}
        </>}</div>
        <div className="topbar-actions">
          {view === 'chat' && (
            <button
              className={`topbar-folder ${sessionProject ? 'has-folder' : ''}`}
              type="button"
              title={sessionProject ? sessionProject.path : 'Choose a folder for this session (/folder)'}
              aria-label={sessionProject ? `Folder: ${sessionProject.name}` : 'Choose folder'}
              disabled={!sessionId}
              onClick={() => setFolderOpen(true)}
            >
              <Icon name={sessionProject ? projectMark(sessionProject.icon) : 'folder'} size={15} />
              <span className="topbar-folder-label">{sessionProject ? sessionProject.name : 'Folder'}</span>
            </button>
          )}
          {view === 'chat' && panel && panel.tabs.length > 0 && <button className={`panel-toggle ${panelOpen ? 'active' : ''} ${panelNew ? 'has-new' : ''}`} type="button" title={panelOpen ? 'Hide panel' : 'Show panel'} aria-label={panelOpen ? 'Hide panel' : 'Show panel'} aria-pressed={panelOpen} onClick={() => setPanelVisible(!panelOpen)}><Icon name="panel-right" size={18} /></button>}
          {view === 'chat' && <button className="topbar-new" type="button" title="New session (⌘K)" aria-label="New session" onClick={() => void newSessionHere()}><Icon name="plus" size={18} /></button>}
          {view === 'chat' && <ConnectionChip state={connection.state} reason={connection.reason} onReconnect={() => socket.reconnect()} />}
        </div>
      </header>
      <Suspense fallback={<div className="panel-state" role="status">Loading…</div>}>
      {view === 'settings'
        ? <Settings section={settingsSection} onSection={setSettingsSection} chatId={chatId} sessionId={sessionId} onClose={leaveSettings} onSessionChange={handleSessionChange} onOpenSession={(id) => void openSession(id)} onStartSession={startSessionFromSettings} theme={theme} onThemeChange={setTheme} palette={effectivePalette} paletteSync={sharedPalette.sync} onPaletteChange={changePalette} onPaletteSyncChange={changePaletteSync} onPaletteStateLoaded={syncSharedPalette} onDirtyChange={noteDirty} onWebTokenChange={() => socket.reconnect()} updateBadge={updateBadge} updatesTick={updatesTick} onUpdateBadgeChange={setUpdateBadge} />
        : view === 'routines'
        ? <Routines chatId={chatId} tick={routinesTick} route={routinesRoute} onRoute={setRoutinesRoute} chat={{ messages, thinking, busy, connection: connection.state, turnEnds, pendingPermission, send: askRoutine, decide }} />
        : view === 'analytics'
        ? <Analytics session={analyticsSession} onSessionChange={setAnalyticsSession} />
        : view === 'crew'
        ? <Crew tick={crewTick} route={crewRoute} onRoute={setCrewRoute} onChatWithBot={(botId) => void newChat({ botId })} />
        : view === 'tasks'
        ? <TaskLists tick={turnEnds} selectedId={tasksRoute} onSelect={setTasksRoute} />
        : view === 'work' && workProject
        ? <FolderInspector project={workProject} tick={turnEnds} onClose={() => { setWorkRoute(null); setView('chat') }} onAskRules={(prompt) => { void send(prompt, 'queue'); setWorkRoute(null); setView('chat') }} />
        : view === 'chat'
        ? <section className="chat-view">
          <div className="messages" id="messages" ref={messagesRef} onScroll={handleThreadScroll}>{thread}</div>
          <Notice notice={notice} onDismiss={() => setNotice(null)} />
          <div className="composer-dock" ref={composerDockRef}>
            {messages.length > 0 && <button className={`jump-latest ${atEnd ? '' : 'on'}`} type="button" title="Go to the latest" aria-label="Go to the latest" onClick={jumpToEnd}><Icon name="arrow-down" size={17} /></button>}
            {pendingPermission && <div className="composer-approval">
              <Permissions key={pendingPermission.id} request={pendingPermission.request} expiresAt={pendingPermission.expiresAt} onDecision={decide} />
            </div>}
            <Composer ref={composerRef} busy={busy} queued={queued} jobs={jobs} onKillJob={(id) => sendSocket({ type: 'job-kill', id })} folders={projects ?? []} bots={sessionBot ? [] : crewBots} provider={identity.provider} providerName={identity.providerName} draftKey={sessionId || chatId} pendingDraftKey={chatId} model={identity.model} context={contextBudget && contextUsed > 0 ? { used: contextUsed, budget: contextBudget } : undefined} effort={effort} focusSignal={composerFocus} plan={plan} planReady={planReady} canPlan={Boolean(sessionProject)} onPlanChange={(next) => { setPlan(next); setPlanSince(next ? messages.length : 0); sendSocket({ type: 'control', action: 'plan', plan: next }) }} onApprovePlan={() => sendSocket({ type: 'control', action: 'approve-plan' })} onSend={(text, intent, files, mentions) => send(text, intent, files, undefined, mentions)} onStop={() => sendSocket({ type: 'control', action: 'stop' })} onModelChange={pickModel} onEffortChange={(effort) => void changeEffort(effort)} />
          </div>
        </section>
        : null}
      </Suspense>
      {/* The Email view is always mounted and hidden rather than torn down and rebuilt,
          so its inbox is read from the start and opening it draws mail instead of a
          loading line. It is told the view itself, not the path, so this is where it draws. */}
      <Email active={view === 'email'} route={emailRoute} onRoute={setEmailRoute} onSeen={clearMailBadge} onStatus={setMailConnected} />
    </main>
    {view === 'chat' && panelOpen && panel && panel.tabs.length > 0 && <Panel view={panel} onClose={() => setPanelVisible(false)} onInput={panelInput} onActivateTab={activateTab} onCloseTab={closeTab} />}
    {folderOpen && (
      <SessionFolder
        current={sessionProject}
        recent={projects ?? []}
        disabled={busy || jobs.length > 0}
        onChoose={chooseSessionFolder}
        onInspect={(id) => {
          setFolderOpen(false)
          setWorkRoute(id)
          setView('work')
        }}
        onStart={(id) => {
          setFolderOpen(false)
          void newChat({ project: id })
        }}
        onClose={() => setFolderOpen(false)}
      />
    )}
    <ConfirmHost />
  </div>
}

/** Sessions bucketed by how recent they are, newest group first — the list itself arrives already sorted newest-first. */
function groupSessions(sessions: SessionSummary[]): SessionGroup[] {
  const day = 86_400_000
  const startOfToday = new Date().setHours(0, 0, 0, 0)
  const ranges: Array<[string, number, number]> = [
    ['Today', startOfToday, Number.POSITIVE_INFINITY],
    ['Yesterday', startOfToday - day, startOfToday],
    ['Previous 7 days', startOfToday - 7 * day, startOfToday - day],
    ['Older', Number.NEGATIVE_INFINITY, startOfToday - 7 * day],
  ]
  return ranges
    .map(([label, from, to]) => ({ label, sessions: sessions.filter((session) => session.updatedAt >= from && session.updatedAt < to) }))
    .filter((group) => group.sessions.length > 0)
}
