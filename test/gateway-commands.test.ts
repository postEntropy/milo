import { describe, expect, it } from 'vitest'
import {
  computerSetupHelp,
  hyprlandPluginLimitation,
  OMARCHY_ACTIVATION_GUIDE,
  type ComputerCapabilityStatus,
} from '../src/core/computer/index.js'
import type { DisplayConfig } from '../src/core/config/schema.js'
import type { ReasoningEffort } from '../src/core/providers/types.js'
import { DefaultPermissionPolicy } from '../src/core/tools/permission.js'
import {
  compactReply,
  decodePermission,
  displayLockMessage,
  effortLockMessage,
  encodePermission,
  handleCommand,
  handleTurnControl,
  isImmediateCrewCommand,
  memoryLockMessage,
  modeLockMessage,
  modelLockMessage,
  parseTurnControl,
  providerLockMessage,
  sessionLockMessage,
  turnOf,
  type TurnControlTarget,
} from '../src/gateways/commands.js'
import { PendingDecisions } from '../src/gateways/pending.js'
import { TurnQueue } from '../src/gateways/turns.js'
import type { MemoryItem } from '../src/core/memory/index.js'
import type { JobInfo } from '../src/core/jobs/index.js'

describe('/crew', () => {
  it('lists bots and shows an assignment by its id', async () => {
    const bots = [{ id: 'bot-1', name: 'Scout', createdAt: 1, assignments: [{ id: 'a', sessionId: 's', mission: 'Review', model: 'm', state: 'completed' as const, startedAt: 1, report: 'Done' }] }]
    expect((await handleCommand('/crew', { crew: () => bots })).reply).toContain('Scout (bot-1)')
    expect((await handleCommand('/crew bot-1', { crew: () => bots })).reply).toContain('Done')
    expect((await handleCommand('/crew unknown', { crew: () => bots })).reply).toContain('No bot')
  })

  it('does not expose Crew when session access is locked', async () => {
    const result = await handleCommand('/crew', { sessionLocked: 'Sessions are locked.', crew: () => { throw new Error('should not read') } })
    expect(result.reply).toBe('Sessions are locked.')
  })

  it('renames a bot through /crew rename', async () => {
    const renamed: Array<[string, string]> = []
    const result = await handleCommand('/crew rename bot-1 Sage Prime', {
      crew: () => [],
      renameCrewBot: async (id, name) => {
        renamed.push([id, name])
        return { id, name, createdAt: 1, assignments: [] }
      },
    })
    expect(renamed).toEqual([['bot-1', 'Sage Prime']])
    expect(result.reply).toBe('Renamed bot bot-1 to Sage Prime.')
    expect((await handleCommand('/crew rename bot-1', { crew: () => [], renameCrewBot: async () => { throw new Error('unused') } })).reply).toBe('Usage: /crew rename <id> <name>.')
  })

  it('shuffles or customizes a bot avatar through /crew avatar', async () => {
    const updates: Array<[string, unknown]> = []
    const shuffled = await handleCommand('/crew avatar bot-1 shuffle', {
      crew: () => [],
      updateCrewAvatar: async (id, patch) => {
        updates.push([id, patch])
        return { id, name: 'Scout', createdAt: 1, avatar: { shape: 'dome', eyes: 'visor', accessory: 'antenna', palette: 'mint' }, assignments: [] }
      },
    })
    expect(updates).toEqual([['bot-1', 'shuffle']])
    expect(shuffled.reply).toContain('Updated avatar for Scout')
    expect(shuffled.reply).toContain('mint dome + antenna')

    const custom = await handleCommand('/crew avatar bot-1 shape=orb eyes=happy palette=ocean', {
      crew: () => [],
      updateCrewAvatar: async (id, patch) => {
        updates.push([id, patch])
        return { id, name: 'Scout', createdAt: 1, avatar: { shape: 'orb', eyes: 'happy', accessory: 'none', palette: 'ocean' }, assignments: [] }
      },
    })
    expect(updates[1]).toEqual(['bot-1', { shape: 'orb', eyes: 'happy', palette: 'ocean' }])
    expect(custom.reply).toContain('ocean orb')
  })

  it('removes a bot through /crew remove', async () => {
    const removed: string[] = []
    const result = await handleCommand('/crew remove bot-1', {
      crew: () => [],
      removeCrewBot: async (id) => {
        removed.push(id)
        return { bot: { id, name: 'Scout', createdAt: 1, assignments: [] }, deletedMemories: 0 }
      },
    })
    expect(removed).toEqual(['bot-1'])
    expect(result.reply).toBe('Removed bot Scout (bot-1).')
    expect((await handleCommand('/crew remove', { crew: () => [], removeCrewBot: async () => { throw new Error('unused') } })).reply).toBe('Usage: /crew remove <id>.')
    expect((await handleCommand('/crew remove bot-1 extra', { crew: () => [], removeCrewBot: async () => { throw new Error('unused') } })).reply).toBe('Usage: /crew remove <id>.')
    expect((await handleCommand('/crew remove bot-1', { crew: () => [] })).reply).toBe('Removing a bot is not available on this surface.')
  })

  it('flags /crew as an immediate queue-bypassing command and formats details and triggers safely', async () => {
    expect(isImmediateCrewCommand('/crew stop bot-1')).toBe(true)
    expect(isImmediateCrewCommand('/crew triggers')).toBe(true)
    expect(isImmediateCrewCommand('/crew trigger pause trig-1')).toBe(true)
    expect(isImmediateCrewCommand('/sessions')).toBe(false)

    let avatarPatch: unknown
    const malformed = await handleCommand('/crew\tavatar\tbot-1\tshape=orb=extra', {
      crew: () => [],
      updateCrewAvatar: async (_id, patch) => {
        avatarPatch = patch
        throw new Error('Invalid enum value')
      },
    })
    expect(avatarPatch).toEqual({ shape: 'orb=extra' })
    expect(malformed.reply).toContain('Invalid enum value')

    const newlineRename = await handleCommand('/crew rename bot-1 Bad\nName', {
      crew: () => [],
      renameCrewBot: async () => { throw new Error('should not apply newline name') },
    })
    expect(newlineRename.reply).toContain('one line')

    const botWithHistory = [{
      id: 'bot-1',
      name: 'Scout',
      createdAt: 1,
      assignments: [
        { id: 'a1', sessionId: 's1', mission: 'First', model: 'm', state: 'completed' as const, startedAt: 1 },
        { id: 'a2', sessionId: 's2', mission: 'Second', model: 'm', state: 'running' as const, startedAt: 2, stopRequestedAt: 3 },
      ],
    }]
    const botReply = (await handleCommand('/crew bot-1', { crew: () => botWithHistory })).reply ?? ''
    expect(botReply.indexOf('Second')).toBeLessThan(botReply.indexOf('First'))
    expect(botReply).toContain('stop requested')

    const triggersList = await handleCommand('/crew triggers', {
      crew: () => botWithHistory,
      listTriggers: () => [{
        id: 'trig-1',
        botId: 'bot-1',
        name: 'Inbox watcher',
        enabled: true,
        source: { kind: 'mail', query: 'label:claims', everyMinutes: 5 },
        mode: 'per-item',
        target: { gateway: 'none' },
        allow: ['gmail_modify'],
        createdAt: 1,
        state: { watermark: 0, seenKeys: [], consecutiveErrors: 0 },
        runs: [],
        sourceLabel: 'Mail: label:claims (every 5m)',
        targetLabel: 'Crew history only',
        status: 'active',
      }],
    })
    expect(triggersList.reply).toContain('Inbox watcher')
    expect(triggersList.reply).toContain('trig-1')

    const pausedReply = await handleCommand('/crew trigger pause trig-1', {
      crew: () => botWithHistory,
      controlTrigger: async (id, action) => ({
        id,
        botId: 'bot-1',
        name: 'Inbox watcher',
        enabled: action === 'resume',
        source: { kind: 'mail', query: 'label:claims', everyMinutes: 5 },
        mode: 'per-item',
        target: { gateway: 'none' },
        allow: [],
        createdAt: 1,
        state: { watermark: 0, seenKeys: [], consecutiveErrors: 0 },
        runs: [],
        sourceLabel: 'Mail: label:claims (every 5m)',
        targetLabel: 'Crew history only',
        status: action === 'resume' ? 'active' : 'paused',
      }),
    })
    expect(pausedReply.reply).toContain('Inbox watcher')
    expect(pausedReply.reply).toContain('paused')
  })
})

describe('/jobs', () => {
  const job = (over: Partial<JobInfo> = {}): JobInfo => ({
    id: 'job_1',
    command: 'yt-dlp https://example.com/v',
    cwd: '/',
    notify: 'auto',
    origin: { gateway: 'cli', chatId: 'main' },
    state: 'running',
    startedAt: Date.now() - 65_000,
    logPath: '/l',
    lines: ['[download] 42%'],
    ...over,
  })

  it('says so plainly when nothing was started', async () => {
    const result = await handleCommand('/jobs', { jobs: () => [] })
    expect(result.handled).toBe(true)
    expect(result.reply).toContain('No background jobs.')
  })

  it('names each job, how it is doing, and its last output line', async () => {
    const result = await handleCommand('/jobs', { jobs: () => [job()] })
    expect(result.reply).toContain('job_1')
    expect(result.reply).toContain('running')
    expect(result.reply).toContain('yt-dlp')
    expect(result.reply).toContain('[download] 42%')
  })

  it('shows the exit code of a job that failed', async () => {
    const result = await handleCommand('/jobs', {
      jobs: () => [job({ state: 'error', exitCode: 1, endedAt: Date.now() })],
    })
    expect(result.reply).toContain('exit 1')
  })

  it('stops a job it was told to kill', async () => {
    const killed: string[] = []
    const result = await handleCommand('/jobs kill job_1', {
      jobs: () => [job()],
      killJob: (id) => {
        killed.push(id)
        return true
      },
    })
    expect(killed).toEqual(['job_1'])
    expect(result.reply).toContain('Stopped job_1')
  })

  it('does not claim to have stopped a job that is not running', async () => {
    const result = await handleCommand('/jobs kill job_9', { jobs: () => [], killJob: () => false })
    expect(result.reply).toContain('No running job "job_9"')
  })

  it('answers an argument it does not know with the valid ones', async () => {
    const result = await handleCommand('/jobs nope', { jobs: () => [job()] })
    expect(result.reply).toContain('/jobs kill <id>')
  })
})

describe('/memory', () => {
  const notes: MemoryItem[] = [
    {
      id: 'aaaa1111-2222-3333-4444-555566667777',
      text: 'Renato prefere bullet points',
      createdAt: Date.parse('2026-07-15T12:00:00Z'),
    },
    {
      id: 'bbbb2222-3333-4444-5555-666677778888',
      text: 'o deploy sai na sexta',
      createdAt: Date.parse('2026-07-14T12:00:00Z'),
    },
  ]

  it('lists what is kept, with an id short enough to type', async () => {
    const result = await handleCommand('/memory', { memories: async () => notes })

    expect(result.handled).toBe(true)
    expect(result.reply).toContain('Renato prefere bullet points')
    expect(result.reply).toContain('aaaa1111')
    expect(result.reply).not.toContain('aaaa1111-2222')
    // When it was said, so a stale note is tellable from a fresh one — day-first,
    // as every surface writes a date. Which day it lands on depends on the zone.
    expect(result.reply).toMatch(/\d{2}\/07\/2026/)
  })

  it('shows superseded, conflict and category metadata on listed notes', async () => {
    const result = await handleCommand('/memory', {
      memories: async () => [
        {
          id: 'cccc3333-0000',
          text: 'Office is in York',
          createdAt: Date.parse('2026-07-14T12:00:00Z'),
          category: 'preference',
          conflictsWith: 'aaaa1111-2222',
          validUntil: Date.parse('2026-07-15T12:00:00Z'),
        },
      ],
    })
    expect(result.reply).toContain('superseded ')
    expect(result.reply).toContain('conflicts with aaaa1111')
    expect(result.reply).toContain('preference')
  })

  it('says so plainly when nothing was kept', async () => {
    const result = await handleCommand('/memory', { memories: async () => [] })
    expect(result.reply).toContain('Nothing is remembered yet')
  })

  it('drops the note it was given', async () => {
    const forgotten: string[] = []
    const result = await handleCommand('/memory forget aaaa1111', {
      memories: async () => notes,
      forgetMemory: async (id) => {
        forgotten.push(id)
        return true
      },
    })

    expect(forgotten).toEqual(['aaaa1111'])
    expect(result.reply).toContain('Forgotten')
    expect(result.reply).toContain('Past messages remain in history')
  })

  it('does not pretend a note that matches nothing was dropped', async () => {
    const result = await handleCommand('/memory forget zzzz', {
      memories: async () => notes,
      forgetMemory: async () => false,
    })
    expect(result.reply).toContain('Nothing matches')
  })

  it('asks for an id when the argument is bare', async () => {
    const result = await handleCommand('/memory forget', { memories: async () => notes })
    expect(result.reply).toContain('Usage: /memory forget <id>')
  })

  it('is locked on a bot that answers more than one person', async () => {
    const result = await handleCommand('/memory', {
      memories: async () => notes,
      memoryLocked: memoryLockMessage({ allowlist: ['1', '2'] }),
    })
    expect(result.reply).toContain('locked')
  })

  it('says it is unavailable on a surface that never wired it', async () => {
    const result = await handleCommand('/memory', {})
    expect(result.reply).toBe('Memory is not available on this surface.')
  })
})

describe('the commands that steer the turn itself', () => {
  /**
   * A turn that stays running until `release`, so there is something to steer,
   * queue behind and stop. Returns what it was handed, which is where `steer`
   * puts a message.
   */
  async function stuckTurn(): Promise<{
    turns: TurnQueue
    handed: () => string[]
    release: () => void
  }> {
    const turns = new TurnQueue()
    let inbox: string[] = []
    let release = (): void => undefined
    const until = new Promise<void>((resolve) => {
      release = resolve
    })
    turns.run('chat-1', async (steering) => {
      inbox = steering
      await until
    })
    // The turn is registered on a microtask, so a command arriving in this same
    // tick would otherwise find nothing running.
    await tick(0)
    return { turns, handed: () => [...inbox], release }
  }

  /**
   * `start` as a gateway implements it: the text goes through the same queue a
   * plain message would, which is what makes a command-asked turn countable.
   */
  function starter(turns: TurnQueue): { start: (text: string) => void; started: string[] } {
    const started: string[] = []
    return {
      start: (text) => {
        started.push(text)
        turns.run('chat-1', async () => undefined)
      },
      started,
    }
  }

  it('only claims the four commands it owns', () => {
    expect(parseTurnControl('/mode ask')).toBeNull()
    expect(parseTurnControl('hello')).toBeNull()
    expect(parseTurnControl('/stop')).toEqual({ action: 'stop' })
    expect(parseTurnControl('/queue read b.txt')).toEqual({ action: 'queue', text: 'read b.txt' })
    expect(parseTurnControl('/steer read b.txt')).toEqual({ action: 'steer', text: 'read b.txt' })
  })

  it('hands /steer to the turn running now', async () => {
    const { turns, handed, release } = await stuckTurn()
    const { start, started } = starter(turns)
    const result = handleTurnControl('/steer read b.txt', { turn: turnOf(turns, 'chat-1'), start })

    expect(result.reply).toContain('running now')
    expect(turns.busy('chat-1')).toBe(true)
    // Handed in, not started: a second turn here is the race steering exists to
    // avoid. The text reaches the model at the turn's next step boundary.
    expect(started).toEqual([])
    expect(handed()).toEqual(['read b.txt'])
    release()
  })

  it('runs /steer as its own turn when nothing is running', () => {
    const turns = new TurnQueue()
    const { start, started } = starter(turns)
    const result = handleTurnControl('/steer hello', { turn: turnOf(turns, 'chat-1'), start })

    expect(result.reply).toContain('Nothing was running')
    expect(started).toEqual(['hello'])
  })

  it('queues /queue behind the turn running now', async () => {
    const { turns, release } = await stuckTurn()
    const { start, started } = starter(turns)
    const result = handleTurnControl('/queue read b.txt', { turn: turnOf(turns, 'chat-1'), start })

    expect(result.reply).toContain('Queued behind')
    expect(started).toEqual(['read b.txt'])
    expect(turns.queued('chat-1')).toBe(1)
    release()
  })

  it('says a command without its text is missing its text', () => {
    const turns = new TurnQueue()
    const context = { turn: turnOf(turns, 'chat-1'), start: (): void => undefined }
    expect(handleTurnControl('/steer', context).reply).toContain('Usage: /steer')
    expect(handleTurnControl('/queue', context).reply).toContain('Usage: /queue')
  })

  it('stops the running turn, and says what it dropped with it', async () => {
    const { turns, release } = await stuckTurn()
    // A second turn is waiting behind the one being stopped.
    let ran = false
    turns.run('chat-1', async () => {
      ran = true
    })
    const result = handleTurnControl('/stop', {
      turn: turnOf(turns, 'chat-1'),
      start: (): void => undefined,
    })

    expect(result.reply).toBe('🛑 Stopped — and dropped 1 message that was waiting behind it.')
    // Dropped, not started once the turn it waited for is gone.
    await tick(20)
    expect(ran).toBe(false)
    release()
  })

  it('stops without dropping anything when nothing was waiting', async () => {
    const { turns, release } = await stuckTurn()
    const result = handleTurnControl('/stop', {
      turn: turnOf(turns, 'chat-1'),
      start: (): void => undefined,
    })

    expect(result.reply).toBe('🛑 Stopped.')
    release()
  })

  it('says so when there is nothing running to stop', () => {
    const turns = new TurnQueue()
    const result = handleTurnControl('/stop', {
      turn: turnOf(turns, 'chat-1'),
      start: (): void => undefined,
    })
    expect(result.reply).toBe('Nothing is running to stop.')
  })

  it('reports a compaction', async () => {
    const result = await handleCommand('/compact', {
      compactSession: async () => ({ folded: 3, tokens: 4200, ms: 1500, summarized: true }),
    })
    expect(result.reply).toContain('3 turns')
    expect(result.reply).toContain('~4200 tokens')
    expect(result.reply).toContain('1.5s')
  })

  it('does not claim a compaction that wrote no summary', async () => {
    const result = await handleCommand('/compact', {
      compactSession: async () => ({ folded: 2, tokens: 900, ms: 12, summarized: false }),
    })
    expect(result.reply).toContain('summary call failed')
  })

  it('reports why there was nothing to compact', async () => {
    const result = await handleCommand('/compact', {
      compactSession: async () => ({
        folded: 0,
        tokens: 0,
        ms: 0,
        summarized: false,
        reason: 'nothing is old enough to fold — the last 6 turns stay',
      }),
    })
    expect(result.reply).toContain('Nothing to compact')
    expect(result.reply).toContain('6 turns stay')
  })
})

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('handleCommand', () => {
  it('ignores normal messages', async () => {
    expect((await handleCommand('hello there', {})).handled).toBe(false)
  })

  it('lists the commands', async () => {
    const result = await handleCommand('/help', {})
    expect(result.handled).toBe(true)
    expect(result.reply).toContain('/mode')
    expect(result.reply).toContain('/sessions')
    expect(result.reply).toContain('/model')
  })

  it('treats /start as help (Telegram suggests it)', async () => {
    expect((await handleCommand('/start', {})).reply).toContain('/mode')
  })

  it('sets the permission mode and writes it down', async () => {
    const policy = new DefaultPermissionPolicy()
    const saved: string[] = []
    const result = await handleCommand('/mode auto', {
      policy,
      persistMode: (mode) => saved.push(mode),
    })

    expect(result.reply).toContain('auto')
    expect(policy.mode).toBe('auto')
    expect(saved).toEqual(['auto'])
  })

  it('reports the current mode for a bad argument', async () => {
    const policy = new DefaultPermissionPolicy({ mode: 'yolo' })
    const result = await handleCommand('/mode nonsense', { policy })
    expect(result.reply).toContain('yolo')
    expect(policy.mode).toBe('yolo')
  })

  it('toggles yolo and writes it down', async () => {
    const policy = new DefaultPermissionPolicy()
    const saved: string[] = []

    await handleCommand('/yolo', { policy, persistMode: (mode) => saved.push(mode) })
    expect(policy.mode).toBe('yolo')

    await handleCommand('/yolo', { policy, persistMode: (mode) => saved.push(mode) })
    expect(policy.mode).toBe('ask')
    expect(saved).toEqual(['yolo', 'ask'])
  })

  it('refuses to change the mode when the surface is locked', async () => {
    const policy = new DefaultPermissionPolicy()
    const saved: string[] = []
    const context = { policy, persistMode: (mode: string) => saved.push(mode), modeLocked: '🔒 locked' }

    expect((await handleCommand('/mode yolo', context)).reply).toBe('🔒 locked')
    expect((await handleCommand('/yolo', context)).reply).toBe('🔒 locked')
    expect(policy.mode).toBe('ask')
    expect(saved).toEqual([])
  })

  it('clears the session', async () => {
    let cleared = false
    const result = await handleCommand('/clear', {
      resetSession: () => {
        cleared = true
      },
    })
    expect(cleared).toBe(true)
    expect(result.reply).toContain('cleared')
  })

  it('blocks /clear when sessions are locked and matches commands case-insensitively', async () => {
    let cleared = false
    const locked = await handleCommand('/CLEAR', {
      sessionLocked: 'locked',
      resetSession: () => {
        cleared = true
      },
    })
    expect(cleared).toBe(false)
    expect(locked.reply).toBe('locked')

    const status = await handleCommand('/STATUS', { status: 'ok' })
    expect(status.reply).toBe('ok')
  })

  it('starts a new session with an optional title', async () => {
    const titles: (string | undefined)[] = []
    const result = await handleCommand('/new my project', {
      newSession: async (title) => {
        titles.push(title)
        return { id: 'calm-otter-7' }
      },
    })

    expect(titles).toEqual(['my project'])
    expect(result.reply).toContain('calm-otter-7')
  })

  it('lists saved sessions', async () => {
    const session = {
      id: 'calm-otter-7',
      createdAt: 0,
      updatedAt: 0,
      messageCount: 2,
      preview: 'hi',
      label: 'hi',
    }
    const result = await handleCommand('/sessions', { listSessions: async () => [session] })
    expect(result.reply).toContain('calm-otter-7')
  })

  it('offers a Markdown rendering of the session list', async () => {
    const result = await handleCommand('/sessions', {
      listSessions: async () => [
        {
          id: 'calm-otter-7',
          title: 'my project',
          createdAt: 0,
          updatedAt: 0,
          messageCount: 2,
          preview: 'hi',
          label: 'my project',
        },
      ],
    })

    expect(result.markdown).toContain('**calm-otter-7 — my project**')
    // The plain rendering stays free of Markdown for the CLI.
    expect(result.reply).not.toContain('**')
  })

  it('keeps the session list compact by showing only the first bullet of a recap', async () => {
    const session = {
      id: 'calm-otter-7',
      createdAt: 0,
      updatedAt: 0,
      messageCount: 5,
      preview: 'initial prompt',
      label: 'initial prompt',
      recap: [
        '- Discussed setting up a bot deployment pipeline.',
        '- Decided to use docker-compose.',
        '- Paths: /opt/milo/docker-compose.yml.',
        '- Left open: backup script configuration.',
      ].join('\n'),
    }
    const result = await handleCommand('/sessions', { listSessions: async () => [session] })
    expect(result.reply).toContain('Discussed setting up a bot deployment pipeline.')
    expect(result.reply).not.toContain('docker-compose')
    expect(result.reply).not.toContain('backup script configuration')
    expect(result.markdown).toContain('> Discussed setting up a bot deployment pipeline.')
    expect(result.markdown).not.toContain('docker-compose')
  })

  it('paginates the session list with 5 sessions per page', async () => {
    const sessions = Array.from({ length: 12 }, (_, i) => ({
      id: `session-${i + 1}`,
      label: `hello ${i + 1}`,
      createdAt: i * 1000,
      updatedAt: i * 1000,
      messageCount: 2,
      preview: `hello ${i + 1}`,
    }))

    const page1 = await handleCommand('/sessions', { listSessions: async () => sessions })
    expect(page1.pagination).toEqual({
      page: 1,
      totalPages: 3,
      totalItems: 12,
      pageSize: 5,
    })
    expect(page1.reply).toContain('session-1')
    expect(page1.reply).toContain('session-5')
    expect(page1.reply).not.toContain('session-6')
    expect(page1.reply).toContain('page 1/3')
    expect(page1.reply).toContain('Next: /sessions 2')

    const page2 = await handleCommand('/sessions 2', { listSessions: async () => sessions })
    expect(page2.pagination?.page).toBe(2)
    expect(page2.reply).toContain('session-6')
    expect(page2.reply).toContain('session-10')
    expect(page2.reply).not.toContain('session-1\n')
    expect(page2.reply).toContain('page 2/3')
    expect(page2.reply).toContain('Next: /sessions 3')

    const page3 = await handleCommand('/sessions 3', { listSessions: async () => sessions })
    expect(page3.pagination?.page).toBe(3)
    expect(page3.reply).toContain('session-11')
    expect(page3.reply).toContain('session-12')
    expect(page3.reply).not.toContain('Next: /sessions')
  })

  it('reports error on invalid page argument for /sessions', async () => {
    const sessions = Array.from({ length: 12 }, (_, i) => ({
      id: `session-${i + 1}`,
      label: `hello ${i + 1}`,
      createdAt: i * 1000,
      updatedAt: i * 1000,
      messageCount: 2,
      preview: `hello ${i + 1}`,
    }))

    const invalid = await handleCommand('/sessions abc', { listSessions: async () => sessions })
    expect(invalid.reply).toBe('Invalid page: "abc". Use /sessions 1..3')
  })

  it('resumes a session and reports unknown ids', async () => {
    let used = ''
    const ok = await handleCommand('/resume calm-otter-7', {
      resumeSession: async (id) => {
        used = id
        return true
      },
    })
    expect(used).toBe('calm-otter-7')
    expect(ok.reply).toContain('Switched to session calm-otter-7')

    const missing = await handleCommand('/resume nope-nope-1', {
      resumeSession: async () => false,
    })
    expect(missing.reply).toContain('No session')

    const noArg = await handleCommand('/resume', { resumeSession: async () => true })
    expect(noArg.reply).toContain('Usage: /resume')
  })

  it('forks a session into a new one and handles missing targets', async () => {
    let forkedId: string | undefined
    let forkedOptions: { upToTurn?: number } | undefined
    const ok = await handleCommand('/fork calm-otter-7 2', {
      forkSession: async (id, options) => {
        forkedId = id
        forkedOptions = options
        return { id: 'swift-falcon-3' }
      },
    })
    expect(forkedId).toBe('calm-otter-7')
    expect(forkedOptions?.upToTurn).toBe(2)
    expect(ok.reply).toContain('Branched into new session: swift-falcon-3')

    const failed = await handleCommand('/fork nope-1', {
      forkSession: async () => null,
    })
    expect(failed.reply).toContain('No session "nope-1"')
  })

  it('shows the current session stats', async () => {
    const result = await handleCommand('/stats', {
      sessionStats: () => ({
        id: 'calm-otter-7',
        createdAt: 0,
        updatedAt: 0,
        messages: 4,
        turns: 2,
        tokens: 100,
        fixedTokens: 20,
        // The ceiling the compaction is measured against, resolved from the
        // model's window: the count is only worth reading beside it.
        maxInputTokens: 70_000,
        compacted: false,
      }),
    })
    expect(result.reply).toContain('calm-otter-7')
    expect(result.reply).toContain('2 turns')
    expect(result.reply).toContain('~120 of 70000 tokens')
    expect(result.reply).not.toContain('compacted')
  })

  it('lists the skills installed, and where a skill goes when there are none', async () => {
    const listed = await handleCommand('/skills', {
      skills: () => [{ name: 'deploy', description: 'How to deploy' }],
    })
    expect(listed.reply).toContain('deploy — How to deploy')

    // A surface with none still says where one goes: the answer to `/skills` on
    // a fresh install is the instruction, not an empty list.
    const none = await handleCommand('/skills', { skills: () => [] })
    expect(none.reply).toContain('No skills found')
    expect(none.reply).toContain('SKILL.md')
  })

  it('names /skills in help', async () => {
    expect((await handleCommand('/help', {})).reply).toContain('/skills')
  })

  it('locks session commands on a shared or open bot', async () => {
    const context = { sessionLocked: '🔒 locked' }
    expect((await handleCommand('/new', context)).reply).toBe('🔒 locked')
    expect((await handleCommand('/sessions', context)).reply).toBe('🔒 locked')
    expect((await handleCommand('/resume x-y-1', context)).reply).toBe('🔒 locked')
  })

  it('points /setup at the terminal', async () => {
    expect((await handleCommand('/setup', {})).reply).toContain('milo setup')
  })

  it('lists the display commands in help', async () => {
    const reply = (await handleCommand('/help', {})).reply ?? ''
    expect(reply).toContain('/tools full|name|off')
    expect(reply).toContain('/thinking expanded|collapsed')
  })

  it('sets how much of a tool call to show, and writes it down', async () => {
    const saved: Partial<DisplayConfig>[] = []
    const result = await handleCommand('/tools name', {
      display: { tools: 'full', thinking: 'expanded' },
      persistDisplay: (patch) => saved.push(patch),
    })

    expect(result.reply).toContain('Tools: name')
    expect(saved).toEqual([{ tools: 'name' }])
  })

  it('says a failure is still reported when tools are off', async () => {
    const result = await handleCommand('/tools off', {
      display: { tools: 'full', thinking: 'expanded' },
      persistDisplay: () => {},
    })

    expect(result.reply).toContain('still reported')
  })

  it('reports the current level for a bad argument', async () => {
    const saved: Partial<DisplayConfig>[] = []
    const result = await handleCommand('/tools nonsense', {
      display: { tools: 'name', thinking: 'collapsed' },
      persistDisplay: (patch) => saved.push(patch),
    })

    expect(result.reply).toContain('Tools: name')
    expect(result.reply).toContain('/tools full|name|off')
    expect(saved).toEqual([])
  })

  it('folds and opens the reasoning, and reports it when asked for nothing', async () => {
    const saved: Partial<DisplayConfig>[] = []
    const context = {
      display: { tools: 'full' as const, thinking: 'expanded' as const },
      persistDisplay: (patch: Partial<DisplayConfig>) => saved.push(patch),
    }

    // No argument reports the state — and says what the command controls: how the
    // reasoning is drawn, not the reasoning itself.
    const reply = (await handleCommand('/thinking', context)).reply ?? ''
    expect(reply).toContain('Thinking display: expanded')
    expect(reply).toContain('the model thinks either way')
    expect(saved).toEqual([])

    await handleCommand('/thinking collapsed', context)
    await handleCommand('/thinking expanded', context)
    // `off` is what this command used to take to hide it: it still folds the thought.
    await handleCommand('/thinking off', context)

    expect(saved).toEqual([{ thinking: 'collapsed' }, { thinking: 'expanded' }, { thinking: 'collapsed' }])
  })

  it('takes the reasoning-effort levels, and reports them when asked for nothing', async () => {
    const saved: ReasoningEffort[] = []
    const context = {
      effort: 'low' as const,
      persistEffort: (effort: ReasoningEffort) => saved.push(effort),
    }

    expect((await handleCommand('/effort', context)).reply).toContain('Reasoning effort: low')
    expect(saved).toEqual([])

    // A surface that reports no effort still names Milo's own, which is medium.
    expect(
      (await handleCommand('/effort', { persistEffort: () => {} })).reply,
    ).toContain('Reasoning effort: medium')

    await handleCommand('/effort high', context)
    // `default` and `off` are both ways of saying "back to Milo's value".
    await handleCommand('/effort default', context)
    await handleCommand('/effort off', context)

    expect(saved).toEqual(['high', 'medium', 'medium'])
  })

  it('refuses an effort change on a bot that answers several people', async () => {
    const saved: ReasoningEffort[] = []
    const locked = effortLockMessage({ allowlist: ['1', '2'] })!
    const context = {
      effort: 'low' as const,
      persistEffort: (effort: ReasoningEffort) => saved.push(effort),
      effortLocked: locked,
    }

    // What an answer costs is not one person's to change for everyone.
    expect((await handleCommand('/effort high', context)).reply).toBe(locked)
    expect(saved).toEqual([])
  })

  it('refuses display changes on a surface without them', async () => {
    expect((await handleCommand('/tools off', {})).reply).toContain('not available')
    expect((await handleCommand('/thinking off', {})).reply).toContain('not available')
  })

  it('refuses them on a bot that answers several people', async () => {
    const saved: Partial<DisplayConfig>[] = []
    const locked = displayLockMessage({ allowlist: ['1', '2'] })!
    const context = {
      display: { tools: 'full' as const, thinking: 'expanded' as const },
      persistDisplay: (patch: Partial<DisplayConfig>) => saved.push(patch),
      displayLocked: locked,
    }

    expect((await handleCommand('/tools off', context)).reply).toBe(locked)
    expect((await handleCommand('/thinking collapsed', context)).reply).toBe(locked)
    expect(saved).toEqual([])
  })

  it('leaves them open for the one person the bot answers', () => {
    expect(displayLockMessage({ allowlist: ['1'], userId: '1' })).toBeUndefined()
  })

  it('locks a list that names a room, because everyone in it passes the gate', () => {
    expect(displayLockMessage({ allowlist: ['-100123'], userId: '1' })).toContain(
      'a room rather than one person',
    )
  })

  it('locks when the caller is not identified', () => {
    expect(displayLockMessage({ allowlist: ['1'] })).toContain('a room rather than one person')
  })

  it('locks a bot that answers anyone, and one that answers several', () => {
    expect(displayLockMessage({ allowlist: [] })).toContain('answers anyone')
    expect(displayLockMessage({ allowlist: ['1', '2'], userId: '1' })).toContain('answers 2 ids')
  })

  it('leaves a surface with no allowlist open: its token is the authorization', () => {
    expect(displayLockMessage({})).toBeUndefined()
  })

  it('reports display settings in /status', async () => {
    const reply = (await handleCommand('/status', { display: { tools: 'off', thinking: 'collapsed' } }))
      .reply
    expect(reply).toContain('Tools: off')
    expect(reply).toContain('thinking display: collapsed')
    expect(reply).toContain('effort: medium')
  })

  it('rejects unknown commands', async () => {
    expect((await handleCommand('/nope', {})).reply).toContain('Unknown command')
  })
})

describe('modeLockMessage', () => {
  it('leaves the person the bot answers alone', () => {
    expect(modeLockMessage({ allowlist: ['42'], userId: '42' })).toBeUndefined()
  })

  it('locks a one-entry list that names a room', () => {
    // One allowed chat is not one allowed person: every member of it passes
    // `isAllowed`, so the mode — confirmations, for all of them — stays put.
    const locked = modeLockMessage({ allowlist: ['-100123'], userId: '42' })
    expect(locked).toContain('a room rather than one person')
    expect(locked).toContain('🔒 /mode')
  })

  it('locks a bot that answers anyone', () => {
    expect(modeLockMessage({ allowlist: [] })).toContain('anyone')
  })

  it('locks a shared bot and says how many', () => {
    expect(modeLockMessage({ allowlist: ['42', '43'], userId: '42' })).toContain('2 ids')
  })

  it('leaves a surface with no allowlist open', () => {
    expect(modeLockMessage({})).toBeUndefined()
  })
})

describe('/provider', () => {
  const providers = [
    { id: 'commandcode', name: 'Command Code' },
    { id: 'openrouter', name: 'OpenRouter' },
  ]

  it('lists the providers available, marking the one in use', async () => {
    const reply = (await handleCommand('/provider', { providers, currentProvider: 'commandcode' })).reply ?? ''
    expect(reply).toContain('commandcode — Command Code (current)')
    expect(reply).toContain('openrouter — OpenRouter')
    expect(reply).toContain('Switch with /provider <id>')
  })

  it('switches and names the provider it landed on', async () => {
    const switched: string[] = []
    const reply = (await handleCommand('/provider openrouter', {
      providers,
      currentProvider: 'commandcode',
      persistProvider: (id) => {
        switched.push(id)
        return { provider: id, name: 'OpenRouter', model: 'some/model' }
      },
    })).reply ?? ''
    expect(switched).toEqual(['openrouter'])
    expect(reply).toContain('OpenRouter')
    expect(reply).toContain('some/model')
  })

  it('answers an unknown id with the valid ones, never a silent switch', async () => {
    let switched = false
    const reply = (await handleCommand('/provider nope', {
      providers,
      currentProvider: 'commandcode',
      persistProvider: (id) => {
        switched = true
        return { provider: id, name: id, model: 'm' }
      },
    })).reply ?? ''
    expect(switched).toBe(false)
    expect(reply).toContain('No provider "nope"')
    expect(reply).toContain('openrouter')
  })

  it('refuses a provider change on a bot that answers several people', async () => {
    const locked = providerLockMessage({ allowlist: ['1', '2'] })!
    const reply = (await handleCommand('/provider openrouter', {
      providers,
      persistProvider: () => ({ provider: 'x', name: 'x', model: 'm' }),
      providerLocked: locked,
    })).reply
    expect(reply).toBe(locked)
  })

  it('says when no provider with a key exists', async () => {
    const reply = (await handleCommand('/provider', { providers: [] })).reply ?? ''
    expect(reply).toContain('No provider with a key is configured')
  })
})

describe('/model', () => {
  const models = [
    { id: 'deepseek/deepseek-v4-flash' },
    { id: 'gpt-5.6-luna' },
    { id: 'claude-sonnet-5' },
  ]

  it('lists the current provider models, marking the one in use', async () => {
    const reply = (await handleCommand('/model', {
      providers: [{ id: 'commandcode', name: 'Command Code' }],
      currentProvider: 'commandcode',
      currentModel: 'gpt-5.6-luna',
      models: async () => models,
    })).reply ?? ''
    expect(reply).toContain('Models for Command Code (3)')
    expect(reply).toContain('gpt-5.6-luna (current)')
    expect(reply).toContain('Switch with /model <id>')
  })

  it('leads with the model in use, so a capped catalog still shows it', async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ id: `model-${String(i).padStart(2, '0')}` }))
    const reply = (await handleCommand('/model', {
      currentProvider: 'commandcode',
      currentModel: 'model-25',
      models: async () => many,
    })).reply ?? ''
    expect(reply).toContain('Models for commandcode (30)')
    expect(reply).toContain('model-25 (current)')
    expect(reply).toContain('and 10 more')
  })

  it('switches and names the model it landed on', async () => {
    const switched: string[] = []
    const reply = (await handleCommand('/model claude-sonnet-5', {
      persistModel: (id) => {
        switched.push(id)
        return { model: id }
      },
    })).reply ?? ''
    expect(switched).toEqual(['claude-sonnet-5'])
    expect(reply).toContain('claude-sonnet-5')
  })

  it('says when the provider lists nothing', async () => {
    const reply = (await handleCommand('/model', {
      currentProvider: 'openrouter',
      models: async () => [],
    })).reply ?? ''
    expect(reply).toContain('No models listed for openrouter')
  })

  it('answers a catalog it could not read, rather than inventing a list', async () => {
    const reply = (await handleCommand('/model', {
      currentProvider: 'custom',
      models: async () => {
        throw new Error('Model catalog URLs must use HTTPS unless they point to localhost.')
      },
    })).reply ?? ''
    expect(reply).toContain('HTTPS')
  })

  it('refuses a model change on a bot that answers several people', async () => {
    const locked = modelLockMessage({ allowlist: ['1', '2'] })!
    const reply = (await handleCommand('/model claude-sonnet-5', {
      persistModel: () => ({ model: 'x' }),
      modelLocked: locked,
    })).reply
    expect(reply).toBe(locked)
  })

  it('says it is unavailable on a surface that never wired it', async () => {
    expect((await handleCommand('/model', {})).reply).toBe(
      'Listing models is not available on this surface.',
    )
    expect((await handleCommand('/model claude-sonnet-5', {})).reply).toBe(
      'Changing the model is not available on this surface.',
    )
  })
})

describe('modelLockMessage', () => {
  it('leaves the person the bot answers alone', () => {
    expect(modelLockMessage({ allowlist: ['42'], userId: '42' })).toBeUndefined()
  })

  it('locks a list that names a room, and one that names anyone', () => {
    expect(modelLockMessage({ allowlist: ['-100123'], userId: '42' })).toContain('a room')
    expect(modelLockMessage({ allowlist: [] })).toContain('anyone')
  })

  it('locks a shared bot and says how many', () => {
    expect(modelLockMessage({ allowlist: ['42', '43'], userId: '42' })).toContain('2 ids')
  })
})

describe('sessionLockMessage', () => {
  it('leaves the person the bot answers alone', () => {
    expect(sessionLockMessage({ allowlist: ['42'], userId: '42' })).toBeUndefined()
  })

  it('locks a list that names a room, and one that names anyone', () => {
    // One member listing or switching sessions would read the others'.
    expect(sessionLockMessage({ allowlist: ['-100123'], userId: '42' })).toContain('a room')
    expect(sessionLockMessage({ allowlist: [] })).toContain('anyone')
  })

  it('locks a shared bot and says how many', () => {
    expect(sessionLockMessage({ allowlist: ['42', '43'], userId: '42' })).toContain('2 ids')
  })
})

describe('permission callback payloads', () => {
  it('round-trips', () => {
    expect(decodePermission(encodePermission('abc', true))).toEqual({
      id: 'abc',
      allowed: true,
      remember: false,
    })
    expect(decodePermission(encodePermission('abc', false))).toEqual({
      id: 'abc',
      allowed: false,
      remember: false,
    })
  })

  it('round-trips an always answer', () => {
    expect(decodePermission(encodePermission('abc', true, true))).toEqual({
      id: 'abc',
      allowed: true,
      remember: true,
    })
    expect(decodePermission('perm:abc:always')).toEqual({ id: 'abc', allowed: true, remember: true })
  })

  it('rejects malformed data', () => {
    expect(decodePermission('nonsense')).toBeNull()
    expect(decodePermission('perm:abc:maybe')).toBeNull()
    expect(decodePermission('perm::allow')).toBeNull()
  })
})

describe('PendingDecisions', () => {
  it('resolves a waiting decision', async () => {
    const pending = new PendingDecisions()
    const waiting = pending.wait('id1', 1000)
    expect(pending.resolve('id1', { allowed: true })).toBe(true)
    expect(await waiting).toEqual({ allowed: true })
    expect(pending.size).toBe(0)
  })

  it('returns false for unknown ids', () => {
    const pending = new PendingDecisions()
    expect(pending.resolve('nope', { allowed: true })).toBe(false)
  })

  it('resolves false on expiry', async () => {
    const pending = new PendingDecisions()
    const waiting = pending.wait('id2', 20)
    expect(await waiting).toEqual({ allowed: false })
    expect(pending.size).toBe(0)
  })

  it('denies the tool when the turn is stopped', async () => {
    const pending = new PendingDecisions()
    const controller = new AbortController()
    const waiting = pending.wait('id3', 60_000, controller.signal)

    controller.abort()

    // Denied rather than left standing: waiting out the five minutes would keep
    // the turn parked with a ✅ still able to allow the tool afterwards.
    expect(await waiting).toEqual({ allowed: false })
    expect(pending.size).toBe(0)
    expect(pending.resolve('id3', { allowed: true })).toBe(false)
  })

  it('takes the answer that came before the stop', async () => {
    const pending = new PendingDecisions()
    const controller = new AbortController()
    const waiting = pending.wait('id4', 60_000, controller.signal)

    expect(pending.resolve('id4', { allowed: true })).toBe(true)
    controller.abort()

    expect(await waiting).toEqual({ allowed: true })
  })

  it('denies at once for a turn stopped before it asked', async () => {
    const pending = new PendingDecisions()
    const controller = new AbortController()
    controller.abort()

    expect(await pending.wait('id5', 60_000, controller.signal)).toEqual({ allowed: false })
    expect(pending.size).toBe(0)
  })

  it('refuses an answer from a session the permission was not put to', async () => {
    const pending = new PendingDecisions()
    const waiting = pending.wait('id6', 60_000, undefined, 'session-a')

    // A different session holding the id cannot answer for it.
    expect(pending.resolve('id6', { allowed: true }, 'session-b')).toBe(false)
    expect(pending.size).toBe(1)

    expect(pending.resolve('id6', { allowed: true }, 'session-a')).toBe(true)
    expect(await waiting).toEqual({ allowed: true })
  })

  it('leaves a permission with no owner answerable by anyone', async () => {
    const pending = new PendingDecisions()
    const waiting = pending.wait('id7', 60_000)

    expect(pending.resolve('id7', { allowed: true })).toBe(true)
    expect(await waiting).toEqual({ allowed: true })
  })
})

describe('a surface that steers with its own machinery', () => {
  it('gets the same commands and the same answers as a bot', () => {
    // The CLI's shape: refs instead of a TurnQueue. What is shared is the
    // vocabulary, so the same commands have to answer the same way there.
    let inbox: string[] | null = ['held']
    const target: TurnControlTarget = {
      steer: (text) => {
        if (!inbox) return false
        inbox.push(text)
        return true
      },
      busy: () => inbox !== null,
      queued: () => 0,
      stop: () => {
        const stopped = inbox !== null
        inbox = null
        return { stopped, dropped: 1 }
      },
    }
    const context = { turn: target, start: (): void => undefined }

    expect(handleTurnControl('/steer go', context).reply).toContain('running now')
    expect(inbox).toEqual(['held', 'go'])

    expect(handleTurnControl('/stop', context).reply).toBe(
      '🛑 Stopped — and dropped 1 message that was waiting behind it.',
    )
    expect(inbox).toBeNull()
    expect(handleTurnControl('/stop', context).reply).toBe('Nothing is running to stop.')
  })

  it('says the same thing about a compaction on every surface', () => {
    expect(compactReply({ folded: 3, tokens: 4200, ms: 1500, summarized: true })).toContain(
      '3 turns (~4200 tokens)',
    )
    expect(
      compactReply({ folded: 2, tokens: 900, ms: 12, summarized: false }),
    ).toContain('summary call failed')
    expect(
      compactReply({ folded: 0, tokens: 0, ms: 0, summarized: false, reason: 'nothing old' }),
    ).toContain('Nothing to compact: nothing old.')
  })
})

describe('/export', () => {
  it('answers an argument it does not know, rather than picking a format', async () => {
    const result = await handleCommand('/export xml', {
      sessionStats: async () => ({
        id: 'x',
        createdAt: 0,
        updatedAt: 0,
        messages: 2,
        turns: 1,
        tokens: 0,
        compacted: false,
      }),
    })
    expect(result.handled).toBe(true)
    expect(result.reply).toContain('/export json')
  })

  it('says so on a surface that has nothing to export from', async () => {
    const result = await handleCommand('/export', {})
    expect(result.reply).toContain('cannot export')
  })
})

describe('/computer setup', () => {
  function computerStatus(overrides: Partial<ComputerCapabilityStatus> = {}): ComputerCapabilityStatus {
    return {
      available: true,
      platform: 'linux',
      sdkVersion: '0.56.4',
      displayServer: 'wayland+xwayland',
      waylandEnabled: true,
      atspiAvailable: true,
      screenCaptureAvailable: true,
      inputModes: {
        accessibility: true,
        windowScopedPointer: false,
        xsendEvent: false,
        hyprlandPlugin: false,
      },
      limitations: [],
      summary: 'Ready (SDK 0.56.4 · wayland+xwayland · AT-SPI ready · capture ready)',
      ...overrides,
    }
  }

  it('opens a new session with the core help prompt when the Hyprland plugin needs activation', async () => {
    for (const state of ['installed_not_loaded', 'loaded_discovery_only', 'loaded_disabled'] as const) {
      const status = computerStatus({
        hyprlandPluginState: state,
        limitations: [hyprlandPluginLimitation(state)!],
      })
      const created: string[] = []
      const result = await handleCommand('/computer setup', {
        probeComputer: async () => status,
        newSession: async () => {
          created.push(`sess-${state}`)
          return { id: `sess-${state}` }
        },
      })

      expect(created).toEqual([`sess-${state}`])
      expect(result.handled).toBe(true)
      expect(result.reply).toContain(`sess-${state}`)
      expect(result.prompt).toBe(computerSetupHelp(status)!.prompt)
      expect(result.prompt).toContain(OMARCHY_ACTIVATION_GUIDE)
    }
  })

  it('omits creating a session when Hyprland input is already ready or not applicable', async () => {
    let created = 0
    const ready = await handleCommand('/computer setup', {
      probeComputer: async () => computerStatus({ hyprlandPluginState: 'input_available' }),
      newSession: async () => {
        created += 1
        return { id: 'should-not-open' }
      },
    })
    expect(ready.handled).toBe(true)
    expect(ready.prompt).toBeUndefined()
    expect(ready.reply).toContain('already ready')

    const nonHyprland = await handleCommand('/computer setup', {
      probeComputer: async () => computerStatus({ hyprlandPluginState: 'not_applicable' }),
      newSession: async () => {
        created += 1
        return { id: 'should-not-open' }
      },
    })
    expect(nonHyprland.handled).toBe(true)
    expect(nonHyprland.prompt).toBeUndefined()
    expect(nonHyprland.reply).toContain('Hyprland Linux host')

    for (const [state, expectedSnippet] of [
      ['loaded_abi_mismatch', 'ABI does not match'],
      ['loaded_unsupported_protocol', 'unsupported input protocol'],
      ['loaded_transport_stopped', 'transport is stopped'],
      ['unverified', 'could not be verified'],
    ] as const) {
      const outcome = await handleCommand('/computer setup', {
        probeComputer: async () => computerStatus({ hyprlandPluginState: state }),
        newSession: async () => {
          created += 1
          return { id: 'should-not-open' }
        },
      })
      expect(outcome.handled).toBe(true)
      expect(outcome.prompt).toBeUndefined()
      expect(outcome.reply).toContain(expectedSnippet)
      expect(outcome.reply).not.toContain('plugin:cua:enabled')
      expect(outcome.reply).not.toContain('reload')
    }
    expect(created).toBe(0)
  })

  it('answers unknown or missing /computer subcommands with the valid usage and respects session locks', async () => {
    let probed = false
    const usageMissing = await handleCommand('/computer', {
      probeComputer: async () => {
        probed = true
        return computerStatus()
      },
    })
    expect(usageMissing.reply).toBe(
      'Usage: /computer setup — start a new session to troubleshoot Hyprland Computer Use setup.',
    )

    const usageUnknown = await handleCommand('/computer status', {
      probeComputer: async () => {
        probed = true
        return computerStatus()
      },
    })
    expect(usageUnknown.reply).toBe(
      'Usage: /computer setup — start a new session to troubleshoot Hyprland Computer Use setup.',
    )
    expect(probed).toBe(false)

    const locked = await handleCommand('/computer setup', {
      sessionLocked: 'Sessions are locked.',
      probeComputer: async () => {
        throw new Error('should not probe when locked')
      },
    })
    expect(locked.reply).toBe('Sessions are locked.')
  })

  it('reports probe errors cleanly instead of failing in silence', async () => {
    const errored = await handleCommand('/computer setup', {
      probeComputer: async () => {
        throw new Error('probe timed out')
      },
      newSession: async () => ({ id: 'unused' }),
    })
    expect(errored.handled).toBe(true)
    expect(errored.prompt).toBeUndefined()
    expect(errored.reply).toContain('probe timed out')
  })
})
