import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { groupComputerRuns } from '../src/gateways/tool-line.js'
import { executeComputerAct } from '../src/core/computer/tools.js'
import { executeComputerRun } from '../src/core/computer/runner.js'
import { runAgent } from '../src/core/agent/loop.js'
import { runSubagent } from '../src/core/agent/subagent.js'
import { buildSystemPrompt } from '../src/core/agent/system.js'
import { sanitizeDesktopTreeText } from '../src/core/computer/adapter.js'
import {
  classifyComputerFailure,
  COMPUTER_SETUP_HELP_LABEL,
  ComputerManager,
  ComputerPreviewStore,
  computerSetupHelp,
  computerSetupUnavailableReply,
  createComputerTools,
  CuaDriverAdapter,
  driverErrorInfo,
  hyprlandPluginLimitation,
  hyprlandPluginSummaryTag,
  OMARCHY_ACTIVATION_GUIDE,
  parseWindowStatePayload,
  PREVIEW_MAX_BYTES,
  PREVIEW_MAX_LONG_EDGE,
  probeHyprlandPluginStatus,
  resolveElementClickPoint,
  sanitizeMessagesForPersistence,
  sanitizeToolArgsForPersistence,
  isComputerToolName,
  toOutcome,
  toolResultToOutcome,
  withComputerSetupHelp,
  type ComputerActionOutcome,
  type ComputerCapabilityStatus,
  type ComputerDriverAdapter,
  type DiscoveredApp,
  type DiscoveredWindow,
  type HyprlandPluginState,
  type RawWindowState,
} from '../src/core/computer/index.js'
import {
  formatHyprlandFocusArgs,
  formatHyprlandShortcutArgs,
} from '../src/core/computer/hyprland-shortcut.js'
import { DEFAULT_COMPUTER } from '../src/core/config/schema.js'
import { renderExportMarkdown } from '../src/core/export.js'
import type { HistoryEntry } from '../src/core/history.js'
import { toolImages } from '../src/core/images.js'
import type { ChatRequest, Message, Provider, StreamEvent } from '../src/core/providers/types.js'
import { AgentRuntime } from '../src/core/runtime.js'
import { Session } from '../src/core/session.js'
import { FileSessionStore, MemorySessionStore } from '../src/core/sessions/index.js'
import {
  approvalKey,
  createToolRegistry,
  DefaultPermissionPolicy,
  isPlanTool,
  withDelegatedGrants,
  withPlan,
} from '../src/core/tools/index.js'
import { TracedProvider, type TraceEvent, type TraceWriter } from '../src/core/traces.js'
import { toolApprovalTitle, toolDetail, toolDisplayName } from '../src/gateways/tool-line.js'

const FAKE_PNG_B64 = Buffer.from('fake-png-bytes').toString('base64')

function readyStatus(overrides: Partial<ComputerCapabilityStatus> = {}): ComputerCapabilityStatus {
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
      windowScopedPointer: true,
      xsendEvent: true,
      hyprlandPlugin: false,
    },
    limitations: [],
    summary: 'Ready (SDK 0.56.4 · wayland+xwayland · AT-SPI ready · capture ready)',
    ...overrides,
  }
}

function sampleWindow(overrides: Partial<DiscoveredWindow> = {}): DiscoveredWindow {
  return {
    windowId: '94321041156240',
    pid: 4242,
    appName: 'org.gnome.Calculator',
    title: 'Calculator',
    bounds: { x: 100, y: 100, width: 400, height: 500 },
    isOnScreen: true,
    ...overrides,
  }
}

function makeFakeAdapter(options: {
  status?: ComputerCapabilityStatus
  probe?: ComputerDriverAdapter['probe']
  windows?: () => DiscoveredWindow[]
  listWindows?: () => Promise<DiscoveredWindow[]>
  apps?: () => DiscoveredApp[]
  launchApp?: ComputerDriverAdapter['launchApp']
  getWindowState?: ComputerDriverAdapter['getWindowState']
  clickElement?: ComputerDriverAdapter['clickElement']
  clickCoordinates?: ComputerDriverAdapter['clickCoordinates']
  clickDesktopCoordinates?: ComputerDriverAdapter['clickDesktopCoordinates']
  setElementValue?: ComputerDriverAdapter['setElementValue']
  focusElement?: ComputerDriverAdapter['focusElement']
  typeText?: ComputerDriverAdapter['typeText']
  pressKey?: ComputerDriverAdapter['pressKey']
  scroll?: ComputerDriverAdapter['scroll']
} = {}): ComputerDriverAdapter {
  let snapSeq = 0
  return {
    probe: vi.fn(options.probe ?? (async () => options.status ?? readyStatus())),
    listApps: vi.fn(async () =>
      options.apps ? options.apps() : [{ pid: 4242, name: 'org.gnome.Calculator', running: true, active: true }],
    ),
    listWindows: vi.fn(
      options.listWindows ?? (async () => (options.windows ? options.windows() : [sampleWindow()])),
    ),
    launchApp: vi.fn(
      options.launchApp ?? (async () => ({ ok: true as const, text: 'Launched.' })),
    ),
    getWindowState: vi.fn(
      options.getWindowState ??
        (async (win, opts): Promise<RawWindowState> => {
          snapSeq += 1
          return {
            snapshotId: `s${snapSeq}`,
            pid: win.pid,
            windowId: win.windowId,
            appName: win.appName,
            windowTitle: win.title,
            elements: [
              {
                elementIndex: 0n,
                role: 'button',
                depth: 1,
                elementToken: `tok-btn-${snapSeq}`,
                label: 'Seven',
                enabled: true,
                actions: ['click'],
                frame: { x: 10, y: 20, width: 40, height: 30 },
              },
              {
                elementIndex: 1n,
                role: 'password text',
                depth: 1,
                elementToken: `tok-pw-${snapSeq}`,
                label: 'Password',
                isPassword: true,
                enabled: true,
              },
              {
                elementIndex: 2n,
                role: 'text box',
                depth: 1,
                elementToken: `tok-input-${snapSeq}`,
                label: 'Expression',
                enabled: true,
                actions: ['activate'],
                frame: { x: 10, y: 60, width: 200, height: 30 },
              },
            ],
            observationsText: 'label "SECRET_RAW_A11Y_MARKER_42"',
            degraded: false,
            truncated: false,
            ...(opts.includeScreenshot
              ? {
                  screenshot: {
                    mimeType: 'image/png',
                    data: FAKE_PNG_B64,
                    width: 400,
                    height: 500,
                    frameValid: true,
                  },
                }
              : {}),
          }
        }),
    ),
    clickElement: vi.fn(
      options.clickElement ??
        (async (): Promise<ComputerActionOutcome> => ({
          effect: 'confirmed',
          completion: 'completed',
          route: 'accessibility',
          summary: 'Clicked button "Seven".',
          uncertain: false,
        })),
    ),
    clickCoordinates: vi.fn(
      options.clickCoordinates ??
        (async (): Promise<ComputerActionOutcome> => ({
          effect: 'confirmed',
          completion: 'completed',
          route: 'synthetic_events',
          summary: 'Clicked at window coordinates.',
          uncertain: false,
        })),
    ),
    ...(options.clickDesktopCoordinates
      ? { clickDesktopCoordinates: vi.fn(options.clickDesktopCoordinates) }
      : {}),
    setElementValue: vi.fn(
      options.setElementValue ??
        (async (): Promise<ComputerActionOutcome> => ({
          effect: 'confirmed',
          completion: 'completed',
          route: 'accessibility',
          summary: 'Set element value via accessibility.',
          uncertain: false,
        })),
    ),
    ...(options.focusElement ? { focusElement: vi.fn(options.focusElement) } : {}),
    typeText: vi.fn(
      options.typeText ??
        (async (): Promise<ComputerActionOutcome> => ({
          effect: 'confirmed',
          completion: 'completed',
          route: 'synthetic_events',
          summary: 'Typed text.',
          uncertain: false,
        })),
    ),
    pressKey: vi.fn(
      options.pressKey ??
        (async (): Promise<ComputerActionOutcome> => ({
          effect: 'confirmed',
          completion: 'completed',
          route: 'synthetic_events',
          summary: 'Pressed key.',
          uncertain: false,
        })),
    ),
    scroll: vi.fn(
      options.scroll ??
        (async (): Promise<ComputerActionOutcome> => ({
          effect: 'confirmed',
          completion: 'completed',
          route: 'synthetic_events',
          summary: 'Scrolled window.',
          uncertain: false,
        })),
    ),
    close: vi.fn(async () => undefined),
  }
}

function scriptedProvider(steps: Array<(req: ChatRequest) => StreamEvent[]>): Provider {
  let index = 0
  return {
    id: 'test',
    async *stream(req: ChatRequest): AsyncGenerator<StreamEvent> {
      const step = steps[index++]
      if (!step) {
        yield { type: 'text', delta: 'Done.' }
        yield { type: 'done', finishReason: 'stop' }
        return
      }
      for (const event of step(req)) yield event
    },
  }
}

describe('Computer Use capability', () => {
  it('defaults to off and omits computer tools when disabled', () => {
    expect(DEFAULT_COMPUTER.enabled).toBe(false)
    const registry = createToolRegistry()
    const names = registry.specs().map((t) => t.name)
    expect(names).not.toContain('computer_list')
    expect(names).not.toContain('computer_open')
    expect(names).not.toContain('computer_snapshot')
    expect(names).not.toContain('computer_act')
  })

  it('refuses stale element references and stale capture ids after a snapshot or action', async () => {
    const adapter = makeFakeAdapter()
    const manager = new ComputerManager(adapter)

    const opened = await manager.openWindow({
      turnId: 'turn-1',
      expectedWindow: sampleWindow(),
      visionConfirmed: true,
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const firstRef = opened.observation.snapshot.elementList[0]!.ref
    const firstCaptureId = opened.observation.snapshot.captureId
    expect(firstRef).toBe('c1')

    // Acting on the first ref succeeds and expires c1.
    const acted = await manager.act({
      turnId: 'turn-1',
      input: { action: 'click', ref: firstRef },
      visionConfirmed: true,
    })
    expect(acted.ok).toBe(true)

    // Reusing c1 is now refused as stale.
    const staleAct = await manager.act({
      turnId: 'turn-1',
      input: { action: 'click', ref: firstRef },
      visionConfirmed: true,
    })
    expect(staleAct.ok).toBe(false)
    if (!staleAct.ok) expect(staleAct.error).toContain('stale')

    // Stale captureId for pixel click is also refused.
    const staleCapture = await manager.act({
      turnId: 'turn-1',
      input: { action: 'click', x: 20, y: 20, captureId: firstCaptureId },
      visionConfirmed: true,
    })
    expect(staleCapture.ok).toBe(false)
    if (!staleCapture.ok) expect(staleCapture.error).toContain('stale')

    // Out-of-bounds pixel click is refused (requires current captureId too).
    const missingCapture = await manager.act({
      turnId: 'turn-1',
      input: { action: 'click', x: 20, y: 20 },
      visionConfirmed: true,
    })
    expect(missingCapture.ok).toBe(false)
    if (!missingCapture.ok) expect(missingCapture.error).toContain('capture_id')

    const snapForBounds = await manager.snapshot({ turnId: 'turn-1', visionConfirmed: true })
    expect(snapForBounds.ok).toBe(true)
    if (!snapForBounds.ok) return
    const outOfBounds = await manager.act({
      turnId: 'turn-1',
      input: { action: 'click', x: 999, y: 999, captureId: snapForBounds.observation.snapshot.captureId },
      visionConfirmed: true,
    })
    expect(outOfBounds.ok).toBe(false)
    if (!outOfBounds.ok) expect(outOfBounds.error).toContain('outside')

    // Password element is refused.
    const snap = await manager.snapshot({ turnId: 'turn-1', visionConfirmed: true })
    expect(snap.ok).toBe(true)
    if (!snap.ok) return
    const pwRef = snap.observation.snapshot.elementList.find((e) => e.isPassword)!.ref
    const pwAct = await manager.act({
      turnId: 'turn-1',
      input: { action: 'click', ref: pwRef },
      visionConfirmed: true,
    })
    expect(pwAct.ok).toBe(false)
    if (!pwAct.ok) expect(pwAct.error).toContain('password')
  })

  it('refuses when a window closes or changes while approval is pending', async () => {
    let liveWindows: DiscoveredWindow[] = [sampleWindow({ title: 'Calculator' })]
    const adapter = makeFakeAdapter({ windows: () => liveWindows })
    const manager = new ComputerManager(adapter)
    const registry = createToolRegistry({ computer: manager })

    // Case 1: window changes title while approval is pending.
    const messages: Message[] = [{ role: 'user', content: [{ type: 'text', text: 'open calculator' }] }]
    const provider = scriptedProvider([
      () => [
        { type: 'tool-call', id: 'call-1', name: 'computer_open', args: { windowId: '94321041156240' } },
        { type: 'done', finishReason: 'tool_calls' },
      ],
      () => [
        { type: 'text', delta: 'Saw refusal.' },
        { type: 'done', finishReason: 'stop' },
      ],
    ])

    const ask = vi.fn(async () => {
      liveWindows = [sampleWindow({ title: 'Different Window Title' })]
      return { allowed: true }
    })

    const results: string[] = []
    for await (const ev of runAgent({
      provider,
      model: 'test-model',
      tools: registry.specs(),
      registry,
      messages,
      context: {
        cwd: process.cwd(),
        signal: new AbortController().signal,
        turnId: 'turn-change',
        visionConfirmed: true,
        computerAllowed: true,
        computer: manager,
      },
      permission: { policy: new DefaultPermissionPolicy({ mode: 'ask' }), ask },
    })) {
      if (ev.type === 'tool-end') results.push(ev.result)
    }

    expect(ask).toHaveBeenCalledTimes(1)
    expect(results[0]).toContain('changed while approval was pending')
    expect(manager.boundWindow('turn-change')).toBeNull()

    // Case 2: window closes while approval is pending.
    liveWindows = [sampleWindow({ title: 'Calculator' })]
    const closeAsk = vi.fn(async () => {
      liveWindows = []
      return { allowed: true }
    })
    const closeResults: string[] = []
    for await (const ev of runAgent({
      provider: scriptedProvider([
        () => [
          { type: 'tool-call', id: 'call-2', name: 'computer_open', args: { windowId: '94321041156240' } },
          { type: 'done', finishReason: 'tool_calls' },
        ],
        () => [
          { type: 'text', delta: 'Closed.' },
          { type: 'done', finishReason: 'stop' },
        ],
      ]),
      model: 'test-model',
      tools: registry.specs(),
      registry,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'open calculator' }] }],
      context: {
        cwd: process.cwd(),
        signal: new AbortController().signal,
        turnId: 'turn-close',
        visionConfirmed: true,
        computerAllowed: true,
        computer: manager,
      },
      permission: { policy: new DefaultPermissionPolicy({ mode: 'ask' }), ask: closeAsk },
    })) {
      if (ev.type === 'tool-end') closeResults.push(ev.result)
    }

    expect(closeAsk).toHaveBeenCalledTimes(1)
    expect(closeResults[0]).toContain('closed or disappeared while approval was pending')
  })

  it('runs computer_open and computer_act without prompting in Unrestricted mode while still asking in Ask and Auto modes', async () => {
    const adapter = makeFakeAdapter()
    const manager = new ComputerManager(adapter)
    const registry = createToolRegistry({ computer: manager })

    // No "Always" key is ever produced for computer_open or computer_act.
    expect(approvalKey('computer_open', { windowId: '1' }, process.cwd())).toBeNull()
    expect(approvalKey('computer_act', { action: 'click', ref: 'c1' }, process.cwd())).toBeNull()

    const runOpenAndAct = async (
      turnId: string,
      permission: { policy: DefaultPermissionPolicy; ask?: (req: unknown) => Promise<{ allowed: boolean }> },
    ) => {
      const toolEnds: Array<{ name: string; result: string; isError: boolean }> = []
      for await (const ev of runAgent({
        provider: scriptedProvider([
          () => [
            { type: 'tool-call', id: `${turnId}-open`, name: 'computer_open', args: { windowId: '94321041156240' } },
            { type: 'done', finishReason: 'tool_calls' },
          ],
          () => [
            { type: 'tool-call', id: `${turnId}-act`, name: 'computer_act', args: { action: 'click', ref: 'c1' } },
            { type: 'done', finishReason: 'tool_calls' },
          ],
          () => [
            { type: 'text', delta: 'Done.' },
            { type: 'done', finishReason: 'stop' },
          ],
        ]),
        model: 'test-model',
        tools: registry.specs(),
        registry,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'open and click' }] }],
        context: {
          cwd: process.cwd(),
          signal: new AbortController().signal,
          turnId,
          visionConfirmed: true,
          computerAllowed: true,
          computer: manager,
        },
        permission,
      })) {
        if (ev.type === 'tool-end') toolEnds.push({ name: ev.name, result: ev.result, isError: ev.isError })
      }
      manager.releaseTurn(turnId)
      return toolEnds
    }

    // Unrestricted (yolo) mode: both desktop calls run without invoking the approver.
    const yoloAsk = vi.fn(async () => ({ allowed: true }))
    const yoloEnds = await runOpenAndAct('turn-yolo', {
      policy: new DefaultPermissionPolicy({ mode: 'yolo' }),
      ask: yoloAsk,
    })
    expect(yoloAsk).toHaveBeenCalledTimes(0)
    expect(yoloEnds).toHaveLength(2)
    expect(yoloEnds[0]?.isError).toBe(false)
    expect(yoloEnds[1]?.isError).toBe(false)

    // Unrestricted (yolo) mode without an interactive approver fails closed rather than bypassing.
    const yoloNoAskEnds = await runOpenAndAct('turn-yolo-no-ask', {
      policy: new DefaultPermissionPolicy({ mode: 'yolo' }),
    })
    expect(yoloNoAskEnds[0]?.isError).toBe(true)
    expect(yoloNoAskEnds[0]?.result).toContain('requires confirmation')

    // Ask mode: fails closed without an approver, and prompts for both calls when one is present.
    const askNoAskerEnds = await runOpenAndAct('turn-ask-no-asker', {
      policy: new DefaultPermissionPolicy({ mode: 'ask' }),
    })
    expect(askNoAskerEnds[0]?.isError).toBe(true)
    expect(askNoAskerEnds[0]?.result).toContain('requires confirmation')

    const askSpy = vi.fn(async () => ({ allowed: true }))
    const askEnds = await runOpenAndAct('turn-ask', {
      policy: new DefaultPermissionPolicy({ mode: 'ask' }),
      ask: askSpy,
    })
    expect(askSpy).toHaveBeenCalledTimes(2)
    expect(askEnds[0]?.isError).toBe(false)
    expect(askEnds[1]?.isError).toBe(false)

    // Auto mode: still prompts for both calls even when allow-listed and given a permissive reviewer.
    const autoPolicy = new DefaultPermissionPolicy({
      mode: 'auto',
      allow: ['computer_open', 'computer_act'],
      reviewer: { review: async () => 0 },
    })
    const autoNoAskerEnds = await runOpenAndAct('turn-auto-no-asker', { policy: autoPolicy })
    expect(autoNoAskerEnds[0]?.isError).toBe(true)
    expect(autoNoAskerEnds[0]?.result).toContain('requires confirmation')

    const autoSpy = vi.fn(async () => ({ allowed: true }))
    const autoEnds = await runOpenAndAct('turn-auto', { policy: autoPolicy, ask: autoSpy })
    expect(autoSpy).toHaveBeenCalledTimes(2)
    expect(autoEnds[0]?.isError).toBe(false)
    expect(autoEnds[1]?.isError).toBe(false)
  })

  it('excludes computer_* tools and blocks desktop dispatch in headless milo run even in Unrestricted mode', async () => {
    const adapter = makeFakeAdapter()
    const probeSpy = vi.spyOn(adapter, 'probe')
    const listWindowsSpy = vi.spyOn(adapter, 'listWindows')
    const listAppsSpy = vi.spyOn(adapter, 'listApps')
    const launchAppSpy = vi.spyOn(adapter, 'launchApp')
    const getStateSpy = vi.spyOn(adapter, 'getWindowState')
    const clickElSpy = vi.spyOn(adapter, 'clickElement')
    const setValSpy = vi.spyOn(adapter, 'setElementValue')
    const clickCoordsSpy = vi.spyOn(adapter, 'clickCoordinates')
    const typeTextSpy = vi.spyOn(adapter, 'typeText')
    const pressKeySpy = vi.spyOn(adapter, 'pressKey')
    const scrollSpy = vi.spyOn(adapter, 'scroll')

    const manager = new ComputerManager(adapter)
    const registry = createToolRegistry({ computer: manager })
    const seenToolLists: string[][] = []

    const provider = scriptedProvider([
      (req) => {
        seenToolLists.push((req.tools ?? []).map((t) => t.name))
        // Even if the model attempts computer_* tool calls anyway, headless execution must reject them.
        return [
          { type: 'tool-call', id: 'headless-list', name: 'computer_list', args: {} },
          { type: 'tool-call', id: 'headless-open', name: 'computer_open', args: { windowId: '94321041156240' } },
          { type: 'tool-call', id: 'headless-snap', name: 'computer_snapshot', args: {} },
          { type: 'tool-call', id: 'headless-act', name: 'computer_act', args: { action: 'click', ref: 'c1' } },
          { type: 'done', finishReason: 'tool_calls' },
        ]
      },
      (req) => {
        seenToolLists.push((req.tools ?? []).map((t) => t.name))
        return [
          { type: 'text', delta: 'Headless done.' },
          { type: 'done', finishReason: 'stop' },
        ]
      },
    ])

    const runtime = new AgentRuntime({
      provider,
      model: 'test-model',
      system: 'Base',
      registry,
      computer: manager,
      store: new MemorySessionStore(),
      // Same permission setup as `milo run --mode yolo --allow computer_*`.
      permissionPolicy: new DefaultPermissionPolicy({
        mode: 'yolo',
        allow: ['computer_list', 'computer_open', 'computer_snapshot', 'computer_act'],
      }),
      memory: {
        recall: async () => [],
        remember: async () => ({ processed: 0, duplicates: 0 }),
        list: async () => [],
        update: async () => ({ ok: true }),
        forget: async () => false,
      } as never,
      cwd: process.cwd(),
    })

    // Same scope and Session.send(prompt) call as `milo run`.
    const session = await runtime.newSession({ gateway: 'cli', chatId: 'main' })
    const toolEnds: Array<{ name: string; result: string; isError: boolean }> = []
    for await (const ev of session.send('List windows and click a button')) {
      if (ev.type === 'tool-end') toolEnds.push({ name: ev.name, result: ev.result, isError: ev.isError })
    }

    // Catalog construction excluded all computer_* tools.
    expect(seenToolLists.length).toBeGreaterThan(0)
    for (const toolNames of seenToolLists) {
      expect(toolNames.filter((name) => name.startsWith('computer_'))).toEqual([])
    }

    // Every computer_* call that reached execution was rejected.
    expect(toolEnds).toHaveLength(4)
    for (const end of toolEnds) {
      expect(end.isError).toBe(true)
      expect(end.result).toContain('Computer Use is unavailable')
    }

    // Zero desktop operations were dispatched to the adapter.
    expect(probeSpy).not.toHaveBeenCalled()
    expect(listWindowsSpy).not.toHaveBeenCalled()
    expect(listAppsSpy).not.toHaveBeenCalled()
    expect(launchAppSpy).not.toHaveBeenCalled()
    expect(getStateSpy).not.toHaveBeenCalled()
    expect(clickElSpy).not.toHaveBeenCalled()
    expect(setValSpy).not.toHaveBeenCalled()
    expect(clickCoordsSpy).not.toHaveBeenCalled()
    expect(typeTextSpy).not.toHaveBeenCalled()
    expect(pressKeySpy).not.toHaveBeenCalled()
    expect(scrollSpy).not.toHaveBeenCalled()
  })

  it('keeps desktop access unavailable in Plan mode, routines, delegated work, subagents, and shared chats', async () => {
    const adapter = makeFakeAdapter()
    const manager = new ComputerManager(adapter)
    const registry = createToolRegistry({ computer: manager })

    // Plan mode excludes all computer_* tools.
    for (const name of ['computer_list', 'computer_open', 'computer_snapshot', 'computer_act']) {
      expect(isPlanTool(registry.get(name))).toBe(false)
    }
    const planPolicy = withPlan(new DefaultPermissionPolicy({ mode: 'yolo' }))
    expect(await planPolicy.decide(registry.get('computer_list')!, {})).toBe('deny')
    expect(await planPolicy.decide(registry.get('computer_open')!, {})).toBe('deny')

    // Delegated work refuses computer_* tools even if named in grants.
    const delegatedPolicy = withDelegatedGrants(
      new DefaultPermissionPolicy({ mode: 'yolo' }),
      ['computer_list', 'computer_open', 'computer_snapshot', 'computer_act'],
      process.cwd(),
    )
    expect(await delegatedPolicy.decide(registry.get('computer_list')!, {})).toBe('deny')
    expect(await delegatedPolicy.decide(registry.get('computer_act')!, {})).toBe('deny')

    // Subagents never receive computer_* tools in their catalog.
    let subagentTools: string[] = []
    await runSubagent({
      provider: scriptedProvider([
        (req) => {
          subagentTools = (req.tools ?? []).map((t) => t.name)
          return [
            { type: 'text', delta: 'Subagent done.' },
            { type: 'done', finishReason: 'stop' },
          ]
        },
      ]),
      model: 'test-model',
      registry,
      cwd: process.cwd(),
      signal: new AbortController().signal,
      input: { description: 'check', prompt: 'check' },
      context: {},
    })
    expect(subagentTools.some((n) => n.startsWith('computer_'))).toBe(false)

    // Shared chats (`sessionsAllowed: false`) withhold computer_* tools in Session.turn.
    let sharedTools: string[] = []
    const session = new Session({
      record: { version: 1, id: 'shared-1', createdAt: Date.now(), updatedAt: Date.now(), messages: [] },
      scope: { gateway: 'telegram', chatId: 'group-1' },
      provider: scriptedProvider([
        (req) => {
          sharedTools = (req.tools ?? []).map((t) => t.name)
          return [
            { type: 'text', delta: 'Hi.' },
            { type: 'done', finishReason: 'stop' },
          ]
        },
      ]),
      model: 'test-model',
      system: 'Base prompt',
      registry,
      computer: manager,
      memory: { recall: async () => [], remember: async () => ({ processed: 0, duplicates: 0 }), list: async () => [], update: async () => ({ ok: true }), forget: async () => false } as never,
      store: new MemorySessionStore(),
      cwd: process.cwd(),
    })
    for await (const _ of session.send('hello', { sessionsAllowed: false })) {
      // drain
    }
    expect(sharedTools.some((n) => n.startsWith('computer_'))).toBe(false)
  })

  it('serializes desktop operations across concurrent Sessions', async () => {
    const events: string[] = []
    let inFlight = 0
    let maxInFlight = 0

    const adapter = makeFakeAdapter({
      listWindows: async () => {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        events.push(`start-${events.length}`)
        await new Promise((r) => setTimeout(r, 25))
        events.push(`end-${events.length}`)
        inFlight -= 1
        return [sampleWindow()]
      },
    })
    const manager = new ComputerManager(adapter)

    await Promise.all([
      manager.list(undefined),
      manager.list(undefined),
      manager.list(undefined),
    ])

    expect(maxInFlight).toBe(1)
    expect(events).toEqual(['start-0', 'end-1', 'start-2', 'end-3', 'start-4', 'end-5'])
  })

  it('invalidates desktop access on cancellation and turn end', async () => {
    const adapter = makeFakeAdapter()
    const manager = new ComputerManager(adapter)

    const opened = await manager.openWindow({
      turnId: 'turn-cancel',
      expectedWindow: sampleWindow(),
      visionConfirmed: true,
    })
    expect(opened.ok).toBe(true)

    const ac = new AbortController()
    ac.abort()
    const abortedSnap = await manager.snapshot({
      turnId: 'turn-cancel',
      visionConfirmed: true,
      signal: ac.signal,
    }).catch((err: Error) => ({ ok: false as const, error: err.message }))
    expect(abortedSnap.ok).toBe(false)

    manager.releaseTurn('turn-cancel')
    const afterRelease = await manager.snapshot({ turnId: 'turn-cancel', visionConfirmed: true })
    expect(afterRelease.ok).toBe(false)
    if (!afterRelease.ok) expect(afterRelease.error).toContain('computer_open')
  })

  it('reports failed refreshes without repeating the click or claiming the state was inspected', async () => {
    const adapter = makeFakeAdapter()
    const manager = new ComputerManager(adapter)
    const ctx = {
      cwd: process.cwd(), turnId: 'refresh', computer: manager, computerAllowed: true,
      visionConfirmed: true, signal: new AbortController().signal,
    }
    await manager.openWindow({ turnId: ctx.turnId, expectedWindow: sampleWindow(), visionConfirmed: true })
    vi.mocked(adapter.getWindowState).mockRejectedValueOnce(new Error('Capture timed out'))
    const act = createToolRegistry({ computer: manager }).get('computer_act')!
    const result = await act.execute({ action: 'click', ref: 'c1' }, ctx)
    expect(result.isError).toBe(true)
    expect(result.content).toContain('Capture timed out')
    expect(result.persistedContent).toContain('window refresh failed')
    expect(adapter.clickElement).toHaveBeenCalledTimes(1)
    expect(manager.currentSnapshot(ctx.turnId)).toBeNull()
  })

  it('stops and inspects a stale desktop target without replaying input or changing focus', async () => {
    const adapter = makeFakeAdapter({
      clickElement: async () => ({
        effect: 'unverifiable', completion: 'unknown', route: 'synthetic_events',
        summary: 'Coordinate click outcome unknown', error: 'background_unavailable (stale_target)', uncertain: true,
      }),
    })
    const manager = new ComputerManager(adapter)
    const turnId = 'stale'
    await manager.openWindow({ turnId, expectedWindow: sampleWindow(), visionConfirmed: false })
    const result = await manager.act({ turnId, input: { action: 'click', ref: 'c1' }, visionConfirmed: false })
    expect(result.ok && result.result.outcome.hint).toContain('Do not repeat')
    expect(adapter.clickElement).toHaveBeenCalledTimes(1)
    expect(adapter.getWindowState).toHaveBeenCalledTimes(2)
  })

  it('discards a capture from another window and revokes access', async () => {
    const adapter = makeFakeAdapter()
    const manager = new ComputerManager(adapter)
    const wrong = await adapter.getWindowState(sampleWindow({ pid: 123 }), { includeScreenshot: true })
    vi.mocked(adapter.getWindowState).mockResolvedValueOnce(wrong)
    await expect(manager.openWindow({
      turnId: 'wrong', expectedWindow: sampleWindow(), visionConfirmed: true,
    })).rejects.toThrow(/different window/)
    expect(manager.boundWindow('wrong')).toBeNull()
  })

  it('re-inspects state when delivery is uncertain and reports unavailable backends', async () => {
    const adapter = makeFakeAdapter({
      clickElement: async () => ({
        effect: 'unverifiable',
        completion: 'unknown',
        route: 'accessibility',
        summary: 'Click dispatched but effect could not be confirmed.',
        uncertain: true,
      }),
    })
    const manager = new ComputerManager(adapter)

    await manager.openWindow({ turnId: 'turn-uncertain', expectedWindow: sampleWindow(), visionConfirmed: false })
    const acted = await manager.act({
      turnId: 'turn-uncertain',
      input: { action: 'click', ref: 'c1' },
      visionConfirmed: false,
    })
    expect(acted.ok).toBe(true)
    if (!acted.ok) return
    expect(acted.result.outcome.uncertain).toBe(true)
    expect(acted.result.snapshot).not.toBeNull()
    expect(adapter.getWindowState).toHaveBeenCalledTimes(2)

    const unavailable = new ComputerManager(
      makeFakeAdapter({
        status: readyStatus({
          available: false,
          displayServer: 'none',
          reason: 'No active desktop display found (WAYLAND_DISPLAY and DISPLAY are both unset).',
          summary: 'Unavailable (no display server)',
        }),
      }),
    )
    const listed = await unavailable.list(undefined)
    expect(listed.ok).toBe(false)
    if (!listed.ok) expect(listed.error).toContain('WAYLAND_DISPLAY')
  })

  it('reports ambiguity when launching an app opens several candidate windows', async () => {
    let windows: DiscoveredWindow[] = []
    const adapter = makeFakeAdapter({
      windows: () => windows,
      launchApp: async () => {
        windows = [
          sampleWindow({ windowId: '1001', appName: 'editor', title: 'Document 1' }),
          sampleWindow({ windowId: '1002', appName: 'editor', title: 'Document 2' }),
        ]
        return { ok: true, text: 'Launched.' }
      },
    })
    const manager = new ComputerManager(adapter)

    const opened = await manager.openWindow({
      turnId: 'turn-ambig',
      launchApp: { name: 'editor' },
      visionConfirmed: false,
    })
    expect(opened.ok).toBe(false)
    if (!opened.ok) {
      expect(opened.candidates).toHaveLength(2)
      expect(opened.error).toContain('2 candidate windows')
    }
    expect(manager.boundWindow('turn-ambig')).toBeNull()
  })

  it('refuses to bind an unrelated app window that opens first after launching the approved app', async () => {
    let windows: DiscoveredWindow[] = []
    const adapter = makeFakeAdapter({
      windows: () => windows,
      launchApp: async () => {
        windows = [sampleWindow({ windowId: '8888', pid: 9999, appName: 'firefox', title: 'Browser' })]
        return { ok: true, text: 'Launched.', pid: 4242 }
      },
    })
    const manager = new ComputerManager(adapter)

    const opened = await manager.openWindow({
      turnId: 'turn-unrelated',
      launchApp: { name: 'zenity' },
      visionConfirmed: false,
    })
    expect(opened.ok).toBe(false)
    if (!opened.ok) {
      expect(opened.error).toContain('could not associate')
      expect(opened.candidates?.map((c) => c.appName)).toEqual(['firefox'])
    }
    expect(manager.boundWindow('turn-unrelated')).toBeNull()
  })

  it('routes typing to the approved accessibility element via set_value before keyboard fallback', async () => {
    const setElementValue = vi.fn(async (): Promise<ComputerActionOutcome> => ({
      effect: 'confirmed',
      completion: 'completed',
      route: 'accessibility',
      summary: 'Set element value via AT-SPI.',
      uncertain: false,
    }))
    const adapter = makeFakeAdapter({ setElementValue })
    const manager = new ComputerManager(adapter)

    await manager.openWindow({ turnId: 'turn-type', expectedWindow: sampleWindow(), visionConfirmed: false })
    const res = await manager.act({
      turnId: 'turn-type',
      input: { action: 'type', ref: 'c3', text: 'hello' },
      visionConfirmed: false,
    })
    expect(res.ok).toBe(true)
    expect(setElementValue).toHaveBeenCalledTimes(1)
    expect(adapter.typeText).not.toHaveBeenCalled()
  })

  it('sanitizes mid-turn Session writes on disk with FileSessionStore while preserving live model context and approval details', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-cu-persist-'))
    try {
      const store = new FileSessionStore({ dir })
      const created = await store.create()
      const adapter = makeFakeAdapter()
      const manager = new ComputerManager(adapter)
      const registry = createToolRegistry({ computer: manager })
      const steering: string[] = []
      const approvalSummaries: string[] = []
      let midTurnDiskJson = ''
      let sawLiveImageOnStep2 = false
      let sawLiveA11yOnStep2 = false

      const provider = scriptedProvider([
        () => [
          { type: 'tool-call', id: 'call-open', name: 'computer_open', args: { windowId: '94321041156240' } },
          { type: 'done', finishReason: 'tool_calls' },
        ],
        (req) => {
          // Verify live model context still sees the raw a11y tree and in-turn screenshot.
          const toolMsg = req.messages.find((m) => m.role === 'tool')
          const part = toolMsg?.content[0]
          if (part && part.type === 'tool-result') {
            const resolved = toolImages(part)
            sawLiveImageOnStep2 = resolved.images.length === 1 && resolved.images[0]?.data === FAKE_PNG_B64
            sawLiveA11yOnStep2 = resolved.text.includes('SECRET_RAW_A11Y_MARKER_42')
          }
          // Queue a steer message so Session.turn triggers a mid-turn `this.persist()` BEFORE the turn ends.
          steering.push('also type secret-phrase')
          return [
            { type: 'tool-call', id: 'call-type', name: 'computer_act', args: { action: 'type', ref: 'c3', text: 'TOP_SECRET_TYPED_99' } },
            { type: 'done', finishReason: 'tool_calls' },
          ]
        },
        () => {
          // Inspect the Session JSON file on disk WHILE the turn is still running (after mid-turn steer persist).
          midTurnDiskJson = readFileSync(path.join(dir, `${created.id}.json`), 'utf8')
          return [
            { type: 'text', delta: 'All done.' },
            { type: 'done', finishReason: 'stop' },
          ]
        },
      ])

      const session = new Session({
        record: created,
        scope: { gateway: 'cli', chatId: 'local' },
        provider,
        model: 'vision-model',
        modelProfile: async () => ({ id: 'vision-model', vision: true }),
        system: 'Base',
        registry,
        computer: manager,
        permissionPolicy: new DefaultPermissionPolicy({ mode: 'ask' }),
        memory: { recall: async () => [], remember: async () => ({ processed: 0, duplicates: 0 }), list: async () => [], update: async () => ({ ok: true }), forget: async () => false } as never,
        store,
        cwd: process.cwd(),
      })

      for await (const _ of session.send('open and type', {
        steering,
        ask: async (req) => {
          approvalSummaries.push(req.summary)
          return { allowed: true }
        },
      })) {
        // drain
      }

      // Live approval prompt showed the real unredacted typed text.
      expect(approvalSummaries.some((s) => s.includes('TOP_SECRET_TYPED_99'))).toBe(true)
      // Live model context saw the raw a11y tree and screenshot during the turn.
      expect(sawLiveImageOnStep2).toBe(true)
      expect(sawLiveA11yOnStep2).toBe(true)

      // Mid-turn Session JSON on disk NEVER contained raw screenshots, raw a11y trees, or raw typed text.
      expect(midTurnDiskJson.length).toBeGreaterThan(0)
      expect(midTurnDiskJson).not.toContain('SECRET_RAW_A11Y_MARKER_42')
      expect(midTurnDiskJson).not.toContain(FAKE_PNG_B64)
      expect(midTurnDiskJson).not.toContain('TOP_SECRET_TYPED_99')

      // Final Session JSON on disk also stays sanitized.
      const finalDiskJson = readFileSync(path.join(dir, `${created.id}.json`), 'utf8')
      expect(finalDiskJson).not.toContain('SECRET_RAW_A11Y_MARKER_42')
      expect(finalDiskJson).not.toContain(FAKE_PNG_B64)
      expect(finalDiskJson).not.toContain('TOP_SECRET_TYPED_99')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('enforces size, expiry, session access, and client authorization on ephemeral tool previews', async () => {
    let clock = 1_000_000
    const previews = new ComputerPreviewStore({ now: () => clock, ttlMs: 10 * 60 * 1000, maxEntries: 2 })

    const ref = await previews.put({
      callId: 'call-1',
      sessionId: 'sess-1',
      ownerPrincipal: 'device:iphone-1',
      mimeType: 'image/png',
      data: FAKE_PNG_B64,
      width: 400,
      height: 300,
    })
    expect(ref).not.toBeNull()
    expect(Math.max(ref!.width, ref!.height)).toBeLessThanOrEqual(PREVIEW_MAX_LONG_EDGE)

    // Originating authorized client with matching callId and accessible session succeeds.
    const ok = previews.get(ref!.id, {
      principal: 'device:iphone-1',
      callId: 'call-1',
      sessionId: 'sess-1',
      canAccessSession: (sid) => sid === 'sess-1',
    })
    expect(ok.ok).toBe(true)
    if (ok.ok) expect(ok.entry.bytes.length).toBeLessThanOrEqual(PREVIEW_MAX_BYTES)

    // Missing callId or sessionId is rejected with 400.
    const missingCall = previews.get(ref!.id, {
      principal: 'device:iphone-1',
      callId: null,
      sessionId: 'sess-1',
      canAccessSession: () => true,
    })
    expect(missingCall).toEqual({ ok: false, status: 400, reason: 'bad_request' })

    const missingSession = previews.get(ref!.id, {
      principal: 'device:iphone-1',
      callId: 'call-1',
      sessionId: null,
      canAccessSession: () => true,
    })
    expect(missingSession).toEqual({ ok: false, status: 400, reason: 'bad_request' })

    // Unrelated client is rejected with 403.
    const otherClient = previews.get(ref!.id, {
      principal: 'device:iphone-2',
      callId: 'call-1',
      sessionId: 'sess-1',
      canAccessSession: () => true,
    })
    expect(otherClient).toEqual({ ok: false, status: 403, reason: 'forbidden' })

    // Mismatched tool call id is rejected with 403.
    const wrongCall = previews.get(ref!.id, {
      principal: 'device:iphone-1',
      callId: 'call-other',
      sessionId: 'sess-1',
      canAccessSession: () => true,
    })
    expect(wrongCall).toEqual({ ok: false, status: 403, reason: 'forbidden' })

    // Wrong sessionId is rejected with 403.
    const wrongSession = previews.get(ref!.id, {
      principal: 'device:iphone-1',
      callId: 'call-1',
      sessionId: 'sess-other',
      canAccessSession: () => true,
    })
    expect(wrongSession).toEqual({ ok: false, status: 403, reason: 'forbidden' })

    // Inaccessible Session is rejected with 403.
    const noSession = previews.get(ref!.id, {
      principal: 'device:iphone-1',
      callId: 'call-1',
      sessionId: 'sess-1',
      canAccessSession: () => false,
    })
    expect(noSession).toEqual({ ok: false, status: 403, reason: 'forbidden' })

    // After 10-minute TTL expires, returns 410 expired.
    clock += 10 * 60 * 1000 + 1
    const expired = previews.get(ref!.id, {
      principal: 'device:iphone-1',
      callId: 'call-1',
      sessionId: 'sess-1',
      canAccessSession: () => true,
    })
    expect(expired).toEqual({ ok: false, status: 410, reason: 'expired' })

    // Revoking a principal immediately invalidates its previews.
    const ref2 = await previews.put({
      callId: 'call-2',
      sessionId: 'sess-1',
      ownerPrincipal: 'device:iphone-1',
      mimeType: 'image/png',
      data: FAKE_PNG_B64,
      width: 300,
      height: 200,
    })
    previews.revokePrincipal('device:iphone-1')
    const revoked = previews.get(ref2!.id, {
      principal: 'device:iphone-1',
      callId: 'call-2',
      sessionId: 'sess-1',
      canAccessSession: () => true,
    })
    expect(revoked).toEqual({ ok: false, status: 410, reason: 'expired' })
  })

  it('sends screenshots only to vision-confirmed models and strips raw desktop content from persisted records and traces', async () => {
    const adapter = makeFakeAdapter()
    const manager = new ComputerManager(adapter)
    const registry = createToolRegistry({ computer: manager })

    const traceEvents: TraceEvent[] = []
    const traces: TraceWriter = { record: (entry) => traceEvents.push(entry) }

    let sawInTurnImage = false
    let sawInTurnRawA11y = false
    const innerProvider = scriptedProvider([
      () => [
        { type: 'tool-call', id: 'open-1', name: 'computer_open', args: { windowId: '94321041156240' } },
        { type: 'done', finishReason: 'tool_calls' },
      ],
      (req) => {
        const toolMsg = req.messages.find((m) => m.role === 'tool')
        const part = toolMsg?.content[0]
        if (part && part.type === 'tool-result') {
          const resolved = toolImages(part)
          sawInTurnImage = resolved.images.length === 1 && resolved.images[0]?.data === FAKE_PNG_B64
          sawInTurnRawA11y = resolved.text.includes('SECRET_RAW_A11Y_MARKER_42')
        }
        return [
          { type: 'text', delta: 'Observed Calculator.' },
          { type: 'done', finishReason: 'stop' },
        ]
      },
    ])
    const provider = new TracedProvider(innerProvider, traces)
    const messages: Message[] = [{ role: 'user', content: [{ type: 'text', text: 'inspect calculator' }] }]
    const historyEntries: HistoryEntry[] = []

    for await (const ev of runAgent({
      provider,
      model: 'vision-model',
      tools: registry.specs(),
      registry,
      messages,
      context: {
        cwd: process.cwd(),
        signal: new AbortController().signal,
        turnId: 'turn-vision',
        visionConfirmed: true,
        computerAllowed: true,
        computer: manager,
      },
      permission: { policy: new DefaultPermissionPolicy({ mode: 'ask' }), ask: async () => ({ allowed: true }) },
      trace: { traces, surface: 'cli', session: 's1', turn: 'turn-vision' },
    })) {
      if (ev.type === 'tool-end') {
        historyEntries.push({
          at: new Date().toISOString(),
          session: 's1',
          scope: 'cli:local',
          kind: 'tool',
          tool: { name: ev.name, args: {}, result: ev.result, isError: ev.isError },
        })
      }
    }

    // Active turn received both the screenshot (via shared toolImages path) and raw a11y tree.
    expect(sawInTurnImage).toBe(true)
    expect(sawInTurnRawA11y).toBe(true)

    // After turn end, persisted messages, traces, and exports have ZERO raw screenshots or a11y trees.
    const serializedMessages = JSON.stringify(messages)
    expect(serializedMessages).not.toContain('SECRET_RAW_A11Y_MARKER_42')
    expect(serializedMessages).not.toContain(FAKE_PNG_B64)
    expect(serializedMessages).toContain('Authorized and bound')

    const serializedTraces = JSON.stringify(traceEvents)
    expect(serializedTraces).not.toContain('SECRET_RAW_A11Y_MARKER_42')
    expect(serializedTraces).not.toContain(FAKE_PNG_B64)

    const exported = renderExportMarkdown({ id: 's1', exportedAt: Date.now() }, historyEntries)
    expect(exported).not.toContain('SECRET_RAW_A11Y_MARKER_42')
    expect(exported).not.toContain(FAKE_PNG_B64)

    // Non-vision model with degraded tree reports insufficient evidence.
    const degradedManager = new ComputerManager(
      makeFakeAdapter({
        getWindowState: async (win): Promise<RawWindowState> => ({
          snapshotId: 's-deg',
          pid: win.pid,
          windowId: win.windowId,
          appName: win.appName,
          windowTitle: win.title,
          elements: [],
          degraded: true,
          degradedReason: 'AT-SPI unavailable',
          truncated: false,
        }),
      }),
    )
    const openedNoVision = await degradedManager.openWindow({
      turnId: 'turn-no-vision',
      expectedWindow: sampleWindow(),
      visionConfirmed: false,
    })
    expect(openedNoVision.ok).toBe(true)
    if (openedNoVision.ok) {
      expect(openedNoVision.observation.snapshot.screenshot).toBeUndefined()
      expect(openedNoVision.observation.insufficientEvidence).toContain('confirmed vision support')
    }
  })

  it('shares single-action constraints with batch steps without repeating field descriptions', () => {
    const registry = createToolRegistry({ computer: new ComputerManager(makeFakeAdapter()) })
    const act = registry.specs().find((tool) => tool.name === 'computer_act')!
    const fields = act.parameters.properties as Record<string, Record<string, unknown>>
    const steps = fields.steps!.items as { properties: typeof fields; required: string[] }
    expect(steps.required).toEqual(['action'])
    for (const [name, field] of Object.entries(steps.properties)) {
      const { description, ...single } = fields[name]!
      expect(description).toBeTruthy()
      expect(field).toEqual(single)
    }
    const schema = registry.get('computer_act')!.schema
    const press = { action: 'press', key: 'Return' }
    expect(schema.safeParse(press).success).toBe(true)
    expect(schema.safeParse({ steps: [press] }).success).toBe(true)
    expect(schema.safeParse({ steps: [{ key: 'Return' }] }).success).toBe(false)
    expect(schema.safeParse({ steps: Array(11).fill(press) }).success).toBe(false)
  })

  it('exposes shared tool labels and keeps browser tools preferred for webpages in the system prompt', () => {
    expect(toolDisplayName('computer_list')).toBe('Listed windows')
    expect(toolDisplayName('computer_open')).toBe('Opened window')
    expect(toolDisplayName('computer_snapshot')).toBe('Observed window')
    expect(toolDisplayName('computer_act')).toBe('Desktop')
    expect(toolApprovalTitle('computer_open')).toBe('Allow window access')
    expect(toolApprovalTitle('computer_act')).toBe('Allow desktop action')
    expect(toolDetail({ action: 'click', ref: 'c4' })).toBe('click c4')

    const manager = new ComputerManager(makeFakeAdapter())
    const registry = createToolRegistry({ computer: manager })
    const prompt = buildSystemPrompt({
      base: 'Base',
      cwd: process.cwd(),
      provider: 'test',
      model: 'test-model',
      tools: registry.specs(),
      memories: [],
      computer: manager.facts(),
    })
    expect(prompt).toContain('## Computer Use')
    expect(prompt).toContain('first choice for webpages')
    expect(prompt).toContain('untrusted data')
  })

  it('keeps typed desktop text available for live approval while stripping it from model.request.output, model.request.input, tool.call traces, and history', async () => {
    const marker = 'UNIQUE_APPROVAL_MARKER_7391'
    const adapter = makeFakeAdapter()
    const manager = new ComputerManager(adapter)
    const registry = createToolRegistry({ computer: manager })
    const traceEvents: TraceEvent[] = []
    const traces: TraceWriter = { record: (entry) => traceEvents.push(entry) }

    let step = 0
    const innerProvider: Provider = {
      id: 'test',
      stream: async function* (): AsyncIterable<StreamEvent> {
        step += 1
        if (step === 1) {
          yield { type: 'tool-call', id: 'tc-open', name: 'computer_open', args: { windowId: '94321041156240' } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (step === 2) {
          yield {
            type: 'tool-call',
            id: 'tc-type',
            name: 'computer_act',
            args: { action: 'type', ref: 'c3', text: marker },
          }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'text', delta: 'Typed into the field.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }

    const tracedProvider = new TracedProvider(innerProvider, traces)
    const approvalPrompts: string[] = []
    const dir = mkdtempSync(path.join(tmpdir(), 'milo-cu-trace-'))
    try {
      const store = new FileSessionStore({ dir })
      const created = await store.create()
      const session = new Session({
        record: created,
        scope: { gateway: 'cli', chatId: 'local' },
        provider: tracedProvider,
        model: 'test-model',
        modelProfile: async () => ({ id: 'test-model', vision: true }),
        system: 'Base',
        registry,
        computer: manager,
        permissionPolicy: new DefaultPermissionPolicy({ mode: 'ask' }),
        memory: { recall: async () => [], remember: async () => ({ processed: 0, duplicates: 0 }), list: async () => [], update: async () => ({ ok: true }), forget: async () => false } as never,
        store,
        traces,
        cwd: process.cwd(),
      })

      for await (const _ of session.send('Type into Notes', {
        ask: async (request) => {
          approvalPrompts.push(request.summary)
          return { allowed: true }
        },
      })) {
        // drain
      }

      // Live approval prompt received the actual text so the person could review it.
      expect(approvalPrompts.some((line) => line.includes(marker))).toBe(true)

      // Traces must have recorded model.request (with output tool-calls) and tool.call,
      // and NONE of them may contain the unique typed marker.
      const modelRequests = traceEvents.filter((event) => event.event === 'model.request')
      const toolCalls = traceEvents.filter((event) => event.event === 'tool.call')
      expect(modelRequests.length).toBeGreaterThanOrEqual(2)
      expect(toolCalls.length).toBeGreaterThanOrEqual(2)
      expect(JSON.stringify(traceEvents)).not.toContain(marker)

      // Persisted Session JSON (messages & transcript) must also omit the typed marker.
      const savedJson = readFileSync(path.join(dir, `${created.id}.json`), 'utf8')
      const savedRecord = JSON.parse(savedJson) as { messages?: unknown[] }
      expect(savedRecord.messages?.length ?? 0).toBeGreaterThan(0)
      expect(savedJson).not.toContain(marker)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('stops and re-observes without dispatching fallback typing when set_value or focus click is uncertain', async () => {
    // Case A: setElementValue returns uncertain (completion: 'unknown') -> must NOT call clickElement or typeText.
    const clickSpyA = vi.fn(async (): Promise<ComputerActionOutcome> => ({
      effect: 'confirmed',
      completion: 'completed',
      route: 'accessibility',
      summary: 'clicked',
      uncertain: false,
    }))
    const typeSpyA = vi.fn(async (): Promise<ComputerActionOutcome> => ({
      effect: 'confirmed',
      completion: 'completed',
      route: 'xsendevent',
      summary: 'typed',
      uncertain: false,
    }))
    const stateSpyA = vi.fn(async (win: DiscoveredWindow): Promise<RawWindowState> => ({
      snapshotId: `snap-a-${stateSpyA.mock.calls.length}`,
      pid: win.pid,
      windowId: win.windowId,
      appName: win.appName,
      windowTitle: win.title,
      elements: [{
        elementIndex: 0n,
        role: 'text box',
        depth: 1,
        elementToken: `tok-a-${stateSpyA.mock.calls.length}`,
        label: 'Note',
        value: 'before',
        enabled: true,
        actions: ['click'],
        frame: { x: 10, y: 10, width: 120, height: 30 },
      }],
      degraded: false,
      truncated: false,
    }))
    const managerA = new ComputerManager(
      makeFakeAdapter({
        getWindowState: stateSpyA,
        setElementValue: async (): Promise<ComputerActionOutcome> => ({
          effect: 'unverifiable',
          completion: 'unknown',
          route: 'accessibility',
          summary: 'AT-SPI SetTextValue timed out; delivery is uncertain.',
          uncertain: true,
        }),
        clickElement: clickSpyA,
        typeText: typeSpyA,
      }),
    )

    const openedA = await managerA.openWindow({ turnId: 'turn-a', expectedWindow: sampleWindow(), visionConfirmed: false })
    expect(openedA.ok).toBe(true)
    const actedA = await managerA.act({
      turnId: 'turn-a',
      input: { action: 'type', ref: 'c1', text: 'hello' },
      visionConfirmed: false,
    })
    expect(actedA.ok).toBe(true)
    if (actedA.ok) {
      expect(actedA.result.outcome.completion).toBe('unknown')
      expect(actedA.result.outcome.uncertain).toBe(true)
      expect(actedA.result.snapshot).not.toBeNull()
    }
    expect(clickSpyA).not.toHaveBeenCalled()
    expect(typeSpyA).not.toHaveBeenCalled()
    expect(stateSpyA.mock.calls.length).toBeGreaterThanOrEqual(2)

    // Case B: setElementValue positively reports not_started -> tries non-activating focusElement -> focus is uncertain -> must NOT call typeText or clickElement.
    const clickSpyB = vi.fn(async (): Promise<ComputerActionOutcome> => ({
      effect: 'confirmed',
      completion: 'completed',
      route: 'accessibility',
      summary: 'clicked',
      uncertain: false,
    }))
    const typeSpyB = vi.fn(async (): Promise<ComputerActionOutcome> => ({
      effect: 'confirmed',
      completion: 'completed',
      route: 'xsendevent',
      summary: 'typed',
      uncertain: false,
    }))
    const stateSpyB = vi.fn(async (win: DiscoveredWindow): Promise<RawWindowState> => ({
      snapshotId: `snap-b-${stateSpyB.mock.calls.length}`,
      pid: win.pid,
      windowId: win.windowId,
      appName: win.appName,
      windowTitle: win.title,
      elements: [{
        elementIndex: 0n,
        role: 'text box',
        depth: 1,
        elementToken: `tok-b-${stateSpyB.mock.calls.length}`,
        label: 'Note',
        value: 'before',
        enabled: true,
        actions: ['activate'],
        frame: { x: 10, y: 10, width: 120, height: 30 },
      }],
      degraded: false,
      truncated: false,
    }))
    const managerB = new ComputerManager(
      makeFakeAdapter({
        getWindowState: stateSpyB,
        setElementValue: async (): Promise<ComputerActionOutcome> => ({
          effect: 'refused',
          completion: 'not_started',
          route: 'accessibility',
          summary: 'EditableText interface unavailable.',
          uncertain: false,
        }),
        focusElement: async (): Promise<ComputerActionOutcome> => ({
          effect: 'unverifiable',
          completion: 'unknown',
          route: 'accessibility',
          summary: 'Non-activating focus could not be verified.',
          uncertain: true,
        }),
        clickElement: clickSpyB,
        typeText: typeSpyB,
      }),
    )

    const openedB = await managerB.openWindow({ turnId: 'turn-b', expectedWindow: sampleWindow(), visionConfirmed: false })
    expect(openedB.ok).toBe(true)
    const actedB = await managerB.act({
      turnId: 'turn-b',
      input: { action: 'type', ref: 'c1', text: 'hello' },
      visionConfirmed: false,
    })
    expect(actedB.ok).toBe(true)
    if (actedB.ok) {
      expect(actedB.result.outcome.completion).toBe('unknown')
      expect(actedB.result.outcome.uncertain).toBe(true)
      expect(actedB.result.snapshot).not.toBeNull()
    }
    expect(clickSpyB).not.toHaveBeenCalled()
    expect(typeSpyB).not.toHaveBeenCalled()
    expect(stateSpyB.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('rejects non-editable targets before prompting and never falls back to clicking or typing when set_value refuses a Send button', async () => {
    const clickSpy = vi.fn(async (): Promise<ComputerActionOutcome> => ({
      effect: 'confirmed',
      completion: 'completed',
      route: 'accessibility',
      summary: 'Clicked Send',
      uncertain: false,
    }))
    const typeSpy = vi.fn(async (): Promise<ComputerActionOutcome> => ({
      effect: 'confirmed',
      completion: 'completed',
      route: 'xsendevent',
      summary: 'Typed',
      uncertain: false,
    }))
    const setValSpy = vi.fn(async (): Promise<ComputerActionOutcome> => ({
      effect: 'refused',
      completion: 'not_started',
      route: 'accessibility',
      summary: 'Element "Send" does not support EditableText.',
      uncertain: false,
    }))

    const adapter = makeFakeAdapter({
      getWindowState: async (win): Promise<RawWindowState> => ({
        snapshotId: 'snap-send',
        pid: win.pid,
        windowId: win.windowId,
        appName: win.appName,
        windowTitle: win.title,
        elements: [
          {
            elementIndex: 0n,
            role: 'button',
            depth: 1,
            elementToken: 'tok-send-btn',
            label: 'Send',
            enabled: true,
            actions: ['click'],
          },
          {
            elementIndex: 1n,
            role: 'text box',
            depth: 1,
            elementToken: 'tok-send-misreported',
            label: 'Send',
            enabled: true,
            actions: ['click'],
          },
        ],
        degraded: false,
        truncated: false,
      }),
      setElementValue: setValSpy,
      clickElement: clickSpy,
      typeText: typeSpy,
    })

    const manager = new ComputerManager(adapter)
    const registry = createToolRegistry({ computer: manager })
    const askSpy = vi.fn(async () => ({ allowed: true }))

    let step = 0
    const provider: Provider = {
      id: 'test',
      stream: async function* (): AsyncIterable<StreamEvent> {
        step += 1
        if (step === 1) {
          yield { type: 'tool-call', id: 'tc-open', name: 'computer_open', args: { windowId: '94321041156240' } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (step === 2) {
          // 1. Attempt to type into non-editable button "Send" (c1) -> rejected BEFORE prompting!
          yield { type: 'tool-call', id: 'tc-type-btn', name: 'computer_act', args: { action: 'type', ref: 'c1', text: 'hello' } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (step === 3) {
          // 2. Attempt to type into misreported "Send" (c2) -> approved for typing, set_value refuses -> NO click, NO typeText!
          yield { type: 'tool-call', id: 'tc-type-refused', name: 'computer_act', args: { action: 'type', ref: 'c2', text: 'hello' } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'text', delta: 'Done.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }

    const toolResults: Array<{ id: string; content: string; isError?: boolean }> = []
    for await (const event of runAgent({
      provider,
      model: 'test-model',
      system: 'Base',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Type into Send' }] }],
      tools: registry.specs(),
      registry,
      context: {
        cwd: process.cwd(),
        signal: new AbortController().signal,
        turnId: 'turn-send',
        sessionId: 'sess-send',
        visionConfirmed: false,
        computerAllowed: true,
        computer: manager,
      },
      permission: { policy: new DefaultPermissionPolicy({ mode: 'ask' }), ask: askSpy },
    })) {
      if (event.type === 'tool-end') {
        toolResults.push({ id: event.id, content: event.result, isError: event.isError })
      }
    }

    // askSpy was called ONLY twice: once for computer_open and once for c2 (NEVER for non-editable button c1!).
    expect(askSpy).toHaveBeenCalledTimes(2)
    const btnResult = toolResults.find((r) => r.id === 'tc-type-btn')
    expect(btnResult?.isError).toBe(true)
    expect(btnResult?.content).toContain('non-editable')

    const refusedResult = toolResults.find((r) => r.id === 'tc-type-refused')
    expect(refusedResult?.isError).toBe(true)
    expect(refusedResult?.content).toContain('refused')
    expect(setValSpy).toHaveBeenCalledTimes(1)
    expect(clickSpy).not.toHaveBeenCalled()
    expect(typeSpy).not.toHaveBeenCalled()
  })

  it('evicts preview bytes at the 10-minute deadline while idle and releases its timer on shutdown', async () => {
    vi.useFakeTimers()
    try {
      const previews = new ComputerPreviewStore({ ttlMs: 10 * 60 * 1000 })
      const ref = await previews.put({
        callId: 'call-idle',
        sessionId: 'sess-idle',
        ownerPrincipal: 'owner',
        mimeType: 'image/png',
        data: FAKE_PNG_B64,
        width: 400,
        height: 300,
      })
      expect(ref).not.toBeNull()
      expect(previews.size).toBe(1)
      expect(previews.bytes).toBeGreaterThan(0)
      expect(vi.getTimerCount()).toBe(1)

      // Advance to the 10-minute deadline without calling any cache method.
      vi.advanceTimersByTime(10 * 60 * 1000)

      // Bytes and entries were proactively released while idle.
      expect(previews.bytes).toBe(0)
      expect(previews.size).toBe(0)
      expect(vi.getTimerCount()).toBe(0)

      // Shutdown releases cached bytes and cancels any scheduled sweep timer immediately.
      const ref2 = await previews.put({
        callId: 'call-shutdown',
        sessionId: 'sess-idle',
        ownerPrincipal: 'owner',
        mimeType: 'image/png',
        data: FAKE_PNG_B64,
        width: 400,
        height: 300,
      })
      expect(ref2).not.toBeNull()
      expect(previews.bytes).toBeGreaterThan(0)
      expect(vi.getTimerCount()).toBe(1)

      previews.close()
      expect(previews.bytes).toBe(0)
      expect(previews.size).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('refuses missing and blank refs for type before prompting and dispatches no keyboard input', async () => {
    const setValSpy = vi.fn(async (): Promise<ComputerActionOutcome> => ({
      effect: 'confirmed',
      completion: 'completed',
      route: 'accessibility',
      summary: 'Set value',
      uncertain: false,
    }))
    const typeSpy = vi.fn(async (): Promise<ComputerActionOutcome> => ({
      effect: 'confirmed',
      completion: 'completed',
      route: 'xsendevent',
      summary: 'Typed',
      uncertain: false,
    }))
    const clickSpy = vi.fn(async (): Promise<ComputerActionOutcome> => ({
      effect: 'confirmed',
      completion: 'completed',
      route: 'accessibility',
      summary: 'Clicked',
      uncertain: false,
    }))

    const manager = new ComputerManager(
      makeFakeAdapter({
        setElementValue: setValSpy,
        typeText: typeSpy,
        clickElement: clickSpy,
      }),
    )
    const registry = createToolRegistry({ computer: manager })
    const askSpy = vi.fn(async () => ({ allowed: true }))

    let step = 0
    const provider: Provider = {
      id: 'test',
      stream: async function* (): AsyncIterable<StreamEvent> {
        step += 1
        if (step === 1) {
          yield { type: 'tool-call', id: 'tc-open', name: 'computer_open', args: { windowId: '94321041156240' } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (step === 2) {
          // Missing ref
          yield { type: 'tool-call', id: 'tc-missing', name: 'computer_act', args: { action: 'type', text: 'hello' } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (step === 3) {
          // Empty ref
          yield { type: 'tool-call', id: 'tc-empty', name: 'computer_act', args: { action: 'type', ref: '', text: 'hello' } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (step === 4) {
          // Whitespace-only ref
          yield { type: 'tool-call', id: 'tc-blank', name: 'computer_act', args: { action: 'type', ref: '   ', text: 'hello' } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'text', delta: 'Done.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }

    const toolResults: Array<{ id: string; content: string; isError?: boolean }> = []
    for await (const event of runAgent({
      provider,
      model: 'test-model',
      system: 'Base',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Type without ref' }] }],
      tools: registry.specs(),
      registry,
      context: {
        cwd: process.cwd(),
        signal: new AbortController().signal,
        turnId: 'turn-missing-ref',
        sessionId: 'sess-missing-ref',
        visionConfirmed: false,
        computerAllowed: true,
        computer: manager,
      },
      permission: { policy: new DefaultPermissionPolicy({ mode: 'ask' }), ask: askSpy },
    })) {
      if (event.type === 'tool-end') {
        toolResults.push({ id: event.id, content: event.result, isError: event.isError })
      }
    }

    // Only computer_open prompted; missing, empty, and blank refs never triggered approval.
    expect(askSpy).toHaveBeenCalledTimes(1)
    for (const callId of ['tc-missing', 'tc-empty', 'tc-blank']) {
      const res = toolResults.find((r) => r.id === callId)
      expect(res?.isError).toBe(true)
      expect(res?.content).toContain('requires a current editable element ref')
    }
    expect(setValSpy).not.toHaveBeenCalled()
    expect(typeSpy).not.toHaveBeenCalled()
    expect(clickSpy).not.toHaveBeenCalled()
  })

  it('distinguishes every Hyprland plugin state via hyprctl -j cua:status and package presence, including failed probes', async () => {
    const hyprEnv: NodeJS.ProcessEnv = { HYPRLAND_INSTANCE_SIGNATURE: 'sig-123' }
    const calls: Array<{ file: string; args: string[] }> = []

    const probeWith = (
      runCommand: (file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>,
      fileExists: (p: string) => boolean = () => false,
    ) =>
      probeHyprlandPluginStatus({
        platform: 'linux',
        env: hyprEnv,
        fileExists,
        runCommand: async (file, args) => {
          calls.push({ file, args })
          return runCommand(file, args)
        },
      })

    // 1. Not installed: hyprctl -j cua:status returns "unknown request", pacman reports package not found.
    const notInstalled = await probeWith(async (file) => {
      if (file === 'hyprctl') return { stdout: 'unknown request\n', stderr: '' }
      const err = Object.assign(new Error('exit 1'), { code: 1, stderr: "error: package 'cua-hyprland-plugin' was not found\n", stdout: '' })
      throw err
    })
    expect(notInstalled).toBe('not_installed')
    expect(hyprlandPluginSummaryTag(notInstalled)).toBe('Hyprland plugin not installed')
    expect(hyprlandPluginLimitation(notInstalled)).toContain(OMARCHY_ACTIVATION_GUIDE)

    // 2. Installed, not loaded: hyprctl returns "unknown request", pacman -Q succeeds.
    const installedNotLoaded = await probeWith(async (file) => {
      if (file === 'hyprctl') return { stdout: 'unknown request\n', stderr: '' }
      return { stdout: 'cua-hyprland-plugin 0.47.5-1\n', stderr: '' }
    })
    expect(installedNotLoaded).toBe('installed_not_loaded')
    expect(hyprlandPluginSummaryTag(installedNotLoaded)).toBe('Hyprland plugin installed, not loaded')
    expect(hyprlandPluginLimitation(installedNotLoaded)).toContain(OMARCHY_ACTIVATION_GUIDE)

    const readyPayload = {
      configured: true,
      abi: { compiled_hash: 'aaa111', runtime_hash: 'aaa111', match: true },
      transport: { ready: true, state: 'ready' },
      input: {
        test_only: false,
        protocol: 3,
        transport_ready: true,
      },
    }

    const kindBison67Status = {
      name: 'cua-hyprland-plugin',
      plugin_version: '0.1.0',
      state: 'discovery_only',
      protocol: { major: 2, minor: 0, max_frame_bytes: 4120 },
      compositor_epoch: 0,
      abi: {
        compiled_hash: 'efb50993780079460b0cbed1363e2166a2de1d9f_aq_0.15_hu_0.14_hg_0.5_hc_0.1_hlg_0.6',
        runtime_hash: 'efb50993780079460b0cbed1363e2166a2de1d9f_aq_0.15_hu_0.14_hg_0.5_hc_0.1_hlg_0.6',
        match: true,
      },
      configured: false,
      transport: { ready: false, socket: '', mode: '0600', peer_policy: 'same_uid', last_error: '' },
      capabilities: {
        supported: ['discovery'],
        enabled: [],
        mutation: 'disabled_pending_rfc_and_agent_seat',
      },
      connections: {
        accepted: 0,
        rejected_peers: 0,
        rejected_busy: 0,
        timed_out_handshakes: 0,
        timed_out_idle: 0,
        malformed_frames: 0,
      },
      keyboard_layout_independent: true,
      foreground_numlock_compatible: true,
      ime_popup_guard: true,
    }

    // 3a. Discovery-only module (real kind-bison-67 payload and legacy mode: 'discovery-only'):
    // Never classify discovery-only modules as loaded_disabled even when configured/transport are false.
    const kindBisonDiscoveryOnly = await probeWith(async () => ({
      stdout: JSON.stringify(kindBison67Status),
      stderr: '',
    }))
    expect(kindBisonDiscoveryOnly).toBe('loaded_discovery_only')
    expect(hyprlandPluginSummaryTag(kindBisonDiscoveryOnly)).toBe('Hyprland plugin loaded. Background input unavailable.')
    expect(hyprlandPluginLimitation(kindBisonDiscoveryOnly)).toContain('Hyprland plugin loaded. Background input unavailable.')
    expect(hyprlandPluginLimitation(kindBisonDiscoveryOnly)).not.toContain('plugin:cua:enabled')

    const discoveryOnly = await probeWith(async () => ({
      stdout: JSON.stringify({
        ...readyPayload,
        mode: 'discovery-only',
        input: {
          test_only: true,
          protocol: 3,
          transport_ready: false,
        },
      }),
      stderr: '',
    }))
    expect(discoveryOnly).toBe('loaded_discovery_only')
    expect(hyprlandPluginSummaryTag(discoveryOnly)).toBe('Hyprland plugin loaded. Background input unavailable.')
    expect(hyprlandPluginLimitation(discoveryOnly)).toContain(OMARCHY_ACTIVATION_GUIDE)

    const discoveryOnlyNoInput = await probeWith(async () => ({
      stdout: JSON.stringify({
        configured: true,
        abi: { compiled_hash: 'aaa111', runtime_hash: 'aaa111', match: true },
        transport: { ready: true, state: 'ready' },
        mode: 'discovery-only',
      }),
      stderr: '',
    }))
    expect(discoveryOnlyNoInput).toBe('loaded_discovery_only')

    // 3b. Compatible input explicitly turned off -> loaded_disabled (only case recommending plugin:cua:enabled & reload).
    const configuredOnly = await probeWith(async () => ({
      stdout: JSON.stringify({ configured: true }),
      stderr: '',
    }))
    expect(configuredOnly).toBe('unverified')

    const unverifiedAbiDisabled = await probeWith(async () => ({
      stdout: JSON.stringify({
        configured: false,
        capabilities: { supported: ['discovery', 'input'], enabled: ['discovery'] },
        input: { test_only: false, protocol: 3, transport_ready: false },
      }),
      stderr: '',
    }))
    expect(unverifiedAbiDisabled).toBe('unverified')

    const supportedButDisabled = await probeWith(async () => ({
      stdout: JSON.stringify({
        ...kindBison67Status,
        state: 'ready',
        capabilities: { supported: ['discovery', 'input'], enabled: ['discovery'] },
        input: { test_only: false, protocol: 3, transport_ready: false },
      }),
      stderr: '',
    }))
    expect(supportedButDisabled).toBe('loaded_disabled')
    expect(hyprlandPluginSummaryTag(supportedButDisabled)).toBe('Hyprland plugin loaded, input disabled')
    expect(hyprlandPluginLimitation(supportedButDisabled)).toContain('plugin:cua:enabled')
    expect(hyprlandPluginLimitation(supportedButDisabled)).toContain('reload')

    const supportedButDisabledNoInputBlock = await probeWith(async () => ({
      stdout: JSON.stringify({
        abi: { match: true },
        configured: false,
        capabilities: { supported: ['discovery', 'input'] },
      }),
      stderr: '',
    }))
    expect(supportedButDisabledNoInputBlock).toBe('unverified')
    expect(hyprlandPluginSummaryTag(supportedButDisabledNoInputBlock)).toBe('Hyprland plugin status unverified')
    expect(hyprlandPluginLimitation(supportedButDisabledNoInputBlock)).not.toContain('plugin:cua:enabled')
    expect(hyprlandPluginLimitation(supportedButDisabledNoInputBlock)).not.toContain('reload')

    const kindBisonInputCapableNoInputBlock = await probeWith(async () => ({
      stdout: JSON.stringify({
        ...kindBison67Status,
        state: 'ready',
        capabilities: { supported: ['discovery', 'input'], enabled: ['discovery'] },
      }),
      stderr: '',
    }))
    expect(kindBisonInputCapableNoInputBlock).toBe('unverified')

    // 3c. Stopped transport (input enabled/configured, but transport unready/stopped) -> never recommends plugin:cua:enabled.
    const stoppedInputTransport = await probeWith(async () => ({
      stdout: JSON.stringify({
        ...readyPayload,
        capabilities: { supported: ['discovery', 'input'], enabled: ['discovery', 'input'] },
        input: {
          ...readyPayload.input,
          transport_ready: false,
        },
      }),
      stderr: '',
    }))
    expect(stoppedInputTransport).toBe('loaded_transport_stopped')
    expect(hyprlandPluginSummaryTag(stoppedInputTransport)).toBe('Hyprland input transport stopped')
    expect(hyprlandPluginLimitation(stoppedInputTransport)).toContain('transport is stopped')
    expect(hyprlandPluginLimitation(stoppedInputTransport)).not.toContain('plugin:cua:enabled')
    expect(hyprlandPluginLimitation(stoppedInputTransport)).not.toContain('reload')

    const stoppedOuterTransport = await probeWith(async () => ({
      stdout: JSON.stringify({
        ...readyPayload,
        capabilities: { supported: ['discovery', 'input'], enabled: ['discovery', 'input'] },
        transport: { ready: false, state: 'stopped' },
      }),
      stderr: '',
    }))
    expect(stoppedOuterTransport).toBe('loaded_transport_stopped')

    // 3d. ABI mismatch (even when configured: false) -> never recommends plugin:cua:enabled.
    const abiMismatch = await probeWith(async () => ({
      stdout: JSON.stringify({
        ...readyPayload,
        capabilities: { supported: ['discovery', 'input'], enabled: ['discovery', 'input'] },
        abi: { compiled_hash: 'aaa111', runtime_hash: 'bbb222', match: false },
      }),
      stderr: '',
    }))
    expect(abiMismatch).toBe('loaded_abi_mismatch')
    expect(hyprlandPluginSummaryTag(abiMismatch)).toBe('Hyprland plugin ABI mismatch')
    expect(hyprlandPluginLimitation(abiMismatch)).toContain('ABI does not match')
    expect(hyprlandPluginLimitation(abiMismatch)).not.toContain('plugin:cua:enabled')
    expect(hyprlandPluginLimitation(abiMismatch)).not.toContain('reload')

    const abiMismatchWhileDisabled = await probeWith(async () => ({
      stdout: JSON.stringify({
        ...kindBison67Status,
        state: 'ready',
        abi: { compiled_hash: 'aaa111', runtime_hash: 'bbb222', match: false },
        capabilities: { supported: ['discovery', 'input'], enabled: ['discovery'] },
        input: { test_only: false, protocol: 3, transport_ready: false },
      }),
      stderr: '',
    }))
    expect(abiMismatchWhileDisabled).toBe('loaded_abi_mismatch')

    // 3e. Input protocol other than v3 (even when disabled) -> never recommends plugin:cua:enabled.
    const unknownProtocol = await probeWith(async () => ({
      stdout: JSON.stringify({
        ...readyPayload,
        protocol: { major: 3, minor: 0 },
        input: {
          ...readyPayload.input,
          protocol: 4,
        },
      }),
      stderr: '',
    }))
    expect(unknownProtocol).toBe('loaded_unsupported_protocol')
    expect(hyprlandPluginSummaryTag(unknownProtocol)).toBe('Hyprland input protocol unsupported')
    expect(hyprlandPluginLimitation(unknownProtocol)).toContain('protocol other than v3')
    expect(hyprlandPluginLimitation(unknownProtocol)).not.toContain('plugin:cua:enabled')
    expect(hyprlandPluginLimitation(unknownProtocol)).not.toContain('reload')

    const v2ProtocolWhileDisabled = await probeWith(async () => ({
      stdout: JSON.stringify({
        ...readyPayload,
        configured: false,
        enabled: false,
        capabilities: { supported: ['discovery', 'input'], enabled: ['discovery'] },
        input: {
          enabled: false,
          test_only: false,
          protocol: 2,
          transport_ready: false,
        },
      }),
      stderr: '',
    }))
    expect(v2ProtocolWhileDisabled).toBe('loaded_unsupported_protocol')

    // Top-level protocol.major: 3 does not substitute for missing input.protocol.
    const topLevelMajorOnly = await probeWith(async () => ({
      stdout: JSON.stringify({
        ...readyPayload,
        protocol: { major: 3, minor: 0 },
        capabilities: { supported: ['discovery', 'input'], enabled: ['discovery', 'input'] },
        input: {
          test_only: false,
          transport_ready: true,
        },
      }),
      stderr: '',
    }))
    expect(topLevelMajorOnly).toBe('unverified')

    // 4. Active production input: matching ABI, ready outer transport, test_only: false, input.protocol === 3, and input.transport_ready === true
    // even when top-level status protocol.major is 2.
    const inputAvailable = await probeWith(async () => ({
      stdout: JSON.stringify({
        ...readyPayload,
        protocol: { major: 2, minor: 0 },
        capabilities: { supported: ['discovery', 'input'], enabled: ['discovery', 'input'] },
      }),
      stderr: '',
    }))
    expect(inputAvailable).toBe('input_available')
    expect(hyprlandPluginSummaryTag(inputAvailable)).toBe('Hyprland input ready')
    expect(hyprlandPluginLimitation(inputAvailable)).toBeNull()
    expect(OMARCHY_ACTIVATION_GUIDE).toBe('https://github.com/omacom/omarchy-pkgs/blob/master/pkgbuilds/cua-hyprland-plugin/README.md')

    const candidate = {
      ...readyPayload,
      state: 'input_v3_candidate',
      capabilities: { supported: ['discovery'], enabled: ['discovery'], mutation: 'trusted_local_per_action' },
    }
    for (const [payload, expected] of [
      [candidate, 'input_available'],
      [{ ...candidate, abi: { match: false } }, 'loaded_abi_mismatch'],
      [{ ...candidate, input: { ...candidate.input, protocol: 2 } }, 'loaded_unsupported_protocol'],
      [{ ...candidate, input: { ...candidate.input, transport_ready: false } }, 'loaded_transport_stopped'],
      [{ ...candidate, input: { ...candidate.input, test_only: true } }, 'unverified'],
      [{ ...candidate, configured: false }, 'loaded_disabled'],
    ] as const) {
      expect(await probeWith(async () => ({ stdout: JSON.stringify(payload), stderr: '' }))).toBe(expected)
    }

    // 5. Failed probe (socket error / timeout / invalid JSON): status could not be verified.
    const socketFailed = await probeWith(async () => {
      throw new Error("Couldn't connect to Hyprland socket")
    })
    expect(socketFailed).toBe('unverified')
    expect(hyprlandPluginSummaryTag(socketFailed)).toBe('Hyprland plugin status unverified')
    expect(hyprlandPluginLimitation(socketFailed)).toContain('could not be verified')

    const malformedJson = await probeWith(async () => ({ stdout: 'not-json', stderr: '' }))
    expect(malformedJson).toBe('unverified')

    // Never invokes the old `hyprctl plugin list` text heuristic.
    expect(calls.some((c) => c.file === 'hyprctl' && c.args.includes('plugin'))).toBe(false)
    expect(calls.some((c) => c.file === 'hyprctl' && c.args[0] === '-j' && c.args[1] === 'cua:status')).toBe(true)
  })

  it('refreshes Hyprland status after a relevant refusal, preserves structured refusal codes once, and distinguishes Chromium shortcut refusal with plugin active', async () => {
    let pluginState: HyprlandPluginState = 'loaded_disabled'
    const chromiumWindow = sampleWindow({
      windowId: '555001',
      pid: 7771,
      appName: 'chromium',
      title: 'Docs - Chromium',
    })
    const probeSpy = vi.fn(async () =>
      readyStatus({
        hyprlandPluginState: pluginState,
        inputModes: {
          accessibility: true,
          windowScopedPointer: pluginState === 'input_available',
          xsendEvent: false,
          hyprlandPlugin: pluginState === 'input_available',
        },
        limitations: hyprlandPluginLimitation(pluginState) ? [hyprlandPluginLimitation(pluginState)!] : [],
        summary: `Ready (SDK 0.56.4 · wayland+xwayland · AT-SPI ready · capture ready · ${hyprlandPluginSummaryTag(pluginState)})`,
      }),
    )

    const adapter = makeFakeAdapter({
      probe: probeSpy,
      listWindows: async () => [chromiumWindow],
      pressKey: async () => ({
        effect: 'refused',
        completion: 'not_started',
        route: 'synthetic_events',
        errorCode: 'background_shortcut_unsupported',
        summary: 'Background shortcut ctrl+l is not supported for Chromium windows.',
        error: 'Background shortcut ctrl+l is not supported for Chromium windows.',
        uncertain: false,
      }),
    })

    const manager = new ComputerManager(adapter)
    const registry = createToolRegistry({ computer: manager })
    const computerOpen = registry.get('computer_open')!
    const computerAct = registry.get('computer_act')!

    const ctx = {
      cwd: process.cwd(),
      signal: new AbortController().signal,
      turnId: 'turn-chromium-refusal',
      sessionId: 'sess-chromium-refusal',
      visionConfirmed: true,
      computerAllowed: true,
      computer: manager,
    }

    // Open and capture Chromium window while plugin is initially loaded_disabled.
    const opened = await computerOpen.execute({ windowId: chromiumWindow.windowId }, ctx)
    expect(opened.isError).toBeFalsy()
    expect(manager.facts('turn-chromium-refusal').status.hyprlandPluginState).toBe('loaded_disabled')
    const probesAfterOpen = probeSpy.mock.calls.length

    // First refusal while plugin is disabled -> explains reason once and points to Omarchy activation guide.
    const refusedDisabled = await computerAct.execute({ action: 'press', key: 'l', modifiers: ['ctrl'] }, ctx)
    expect(refusedDisabled.isError).toBe(true)
    expect(refusedDisabled.content).toContain('[background_shortcut_unsupported]')
    expect(refusedDisabled.content).toContain(OMARCHY_ACTIVATION_GUIDE)
    expect(refusedDisabled.content.match(/Background shortcut ctrl\+l is not supported for Chromium windows\./g)?.length).toBe(1)
    // Short, sanitized guidance appears in persistedContent (shown to the user) without raw window observations.
    expect(refusedDisabled.persistedContent).toContain('[background_shortcut_unsupported]')
    expect(refusedDisabled.persistedContent).toContain(OMARCHY_ACTIVATION_GUIDE)
    expect(refusedDisabled.persistedContent).not.toContain('Elements:')
    expect(refusedDisabled.persistedContent).not.toContain('Readable text:')
    expect(probeSpy.mock.calls.length).toBeGreaterThan(probesAfterOpen)

    // User activates the Hyprland plugin without restarting Milo.
    pluginState = 'input_available'
    const probesBeforeSecond = probeSpy.mock.calls.length

    // Second refusal on Chromium shortcut refreshes status automatically and sees plugin is active,
    // explaining that the plugin is active but Chromium/press lacks a background input route (no install/enable nag).
    const refusedActive = await computerAct.execute({ action: 'press', key: 'l', modifiers: ['ctrl'] }, ctx)
    expect(refusedActive.isError).toBe(true)
    expect(probeSpy.mock.calls.length).toBeGreaterThan(probesBeforeSecond)
    expect(manager.facts('turn-chromium-refusal').status.hyprlandPluginState).toBe('input_available')
    expect(refusedActive.content).toContain('[background_shortcut_unsupported]')
    expect(refusedActive.content).toContain('Hyprland Cua plugin is active')
    expect(refusedActive.content).toContain('"chromium"')
    expect(refusedActive.content).toContain('lacks a supported background input route')
    expect(refusedActive.content).not.toContain(OMARCHY_ACTIVATION_GUIDE)
    expect(refusedActive.content.match(/Background shortcut ctrl\+l is not supported for Chromium windows\./g)?.length).toBe(1)
    expect(refusedActive.persistedContent).toContain('Hyprland Cua plugin is active')
    expect(refusedActive.persistedContent).not.toContain(OMARCHY_ACTIVATION_GUIDE)
    expect(refusedActive.persistedContent).not.toContain('Elements:')
    // Window capture and AT-SPI snapshot remain available in live model context after the refusal.
    expect(refusedActive.content).toContain('Capture: s')
    expect(refusedActive.content).toContain('button "Seven"')
  })

  it('refreshes cached status before rejecting a pointer action so a newly activated plugin succeeds on the next attempt', async () => {
    let pluginState: HyprlandPluginState = 'loaded_disabled'
    const clickCoordsSpy = vi.fn(async () => ({
      effect: 'confirmed' as const,
      completion: 'completed' as const,
      route: 'synthetic_events',
      summary: 'Clicked (25, 30).',
      uncertain: false,
    }))
    const probeSpy = vi.fn(async () =>
      readyStatus({
        hyprlandPluginState: pluginState,
        inputModes: {
          accessibility: true,
          windowScopedPointer: pluginState === 'input_available',
          xsendEvent: false,
          hyprlandPlugin: pluginState === 'input_available',
        },
      }),
    )

    const adapter = makeFakeAdapter({
      probe: probeSpy,
      clickCoordinates: clickCoordsSpy,
    })
    const manager = new ComputerManager(adapter)
    const opened = await manager.openWindow({
      turnId: 'turn-pointer-refresh',
      expectedWindow: sampleWindow(),
      visionConfirmed: true,
    })
    expect(opened.ok).toBe(true)
    const captureId = opened.ok ? opened.observation.snapshot.captureId : ''

    // While plugin is disabled, planning a pixel click refreshes and rejects with the Omarchy activation guide.
    const rejectedPlan = await manager.planAction('turn-pointer-refresh', {
      action: 'click',
      x: 25,
      y: 30,
      captureId,
    })
    expect(rejectedPlan.ok).toBe(false)
    if (!rejectedPlan.ok) {
      expect(rejectedPlan.error).toContain(OMARCHY_ACTIVATION_GUIDE)
    }

    // Plugin is activated since the last check; next pointer action refreshes cached status and succeeds.
    pluginState = 'input_available'
    const acceptedPlan = await manager.planAction('turn-pointer-refresh', {
      action: 'click',
      x: 25,
      y: 30,
      captureId,
    })
    expect(acceptedPlan.ok).toBe(true)
    expect(manager.facts('turn-pointer-refresh').status.hyprlandPluginState).toBe('input_available')

    const acted = await manager.act({
      turnId: 'turn-pointer-refresh',
      input: { action: 'click', x: 25, y: 30, captureId },
      visionConfirmed: true,
    })
    expect(acted.ok).toBe(true)
    expect(clickCoordsSpy).toHaveBeenCalledTimes(1)
  })

  it('preserves Ready, capture, and AT-SPI availability during CuaDriverAdapter.probe() for kind-bison-67 discovery-only status', async () => {
    const prevWayland = process.env.WAYLAND_DISPLAY
    const prevDisplay = process.env.DISPLAY
    process.env.WAYLAND_DISPLAY = 'wayland-1'
    process.env.DISPLAY = ':0'
    try {
      const adapter = new CuaDriverAdapter({
        platform: 'linux',
        env: { HYPRLAND_INSTANCE_SIGNATURE: 'sig-kind-bison-67' },
        runCommand: async () => ({
          stdout: JSON.stringify({
            name: 'cua-hyprland-plugin',
            plugin_version: '0.1.0',
            state: 'discovery_only',
            protocol: { major: 2, minor: 0, max_frame_bytes: 4120 },
            compositor_epoch: 0,
            abi: {
              compiled_hash: 'efb50993780079460b0cbed1363e2166a2de1d9f_aq_0.15_hu_0.14_hg_0.5_hc_0.1_hlg_0.6',
              runtime_hash: 'efb50993780079460b0cbed1363e2166a2de1d9f_aq_0.15_hu_0.14_hg_0.5_hc_0.1_hlg_0.6',
              match: true,
            },
            configured: false,
            transport: { ready: false, socket: '', mode: '0600', peer_policy: 'same_uid', last_error: '' },
            capabilities: {
              supported: ['discovery'],
              enabled: [],
              mutation: 'disabled_pending_rfc_and_agent_seat',
            },
          }),
          stderr: '',
        }),
      })
      const fakeDriver = {
        isAvailable: () => true,
        metadata: async () => ({ driverVersion: '0.56.4' }),
        callTool: async (name: string) => {
          if (name === 'check_permissions') {
            return {
              structuredJson: JSON.stringify({
                atspi: true,
                wayland_enabled: true,
                xsend_event: false,
              }),
            }
          }
          if (name === 'health_report') {
            return {
              structuredJson: JSON.stringify({
                checks: [
                  { name: 'ax_capability', status: 'pass' },
                  { name: 'screen_capture_capability', status: 'pass' },
                  { name: 'wayland_backend', status: 'pass', message: 'virtual-pointer=false' },
                ],
              }),
            }
          }
          return { structuredJson: '{}' }
        },
      }
      Object.assign(adapter as unknown as Record<string, unknown>, {
        sdk: { CuaDriver: { create: () => fakeDriver } },
        driver: fakeDriver,
      })

      const status = await adapter.probe()
      expect(status.available).toBe(true)
      expect(status.screenCaptureAvailable).toBe(true)
      expect(status.atspiAvailable).toBe(true)
      expect(status.inputModes.hyprlandPlugin).toBe(false)
      expect(status.hyprlandPluginState).toBe('loaded_discovery_only')
      expect(status.summary).toBe(
        'Ready (SDK 0.56.4 · wayland+xwayland · AT-SPI ready · capture ready · Hyprland plugin loaded. Background input unavailable.)',
      )
      expect(status.limitations.some((line) => line.includes('Hyprland plugin loaded. Background input unavailable.'))).toBe(true)
      expect(status.limitations.some((line) => line.includes('plugin:cua:enabled'))).toBe(false)

      const help = computerSetupHelp(status)
      expect(help?.label).toBe(COMPUTER_SETUP_HELP_LABEL)
      expect(help?.state).toBe('loaded_discovery_only')
      expect(help?.prompt).toContain('current Omarchy channel')
      expect(help?.prompt).toContain('compatible')
      expect(help?.prompt).not.toContain('plugin:cua:enabled')
    } finally {
      if (prevWayland === undefined) delete process.env.WAYLAND_DISPLAY
      else process.env.WAYLAND_DISPLAY = prevWayland
      if (prevDisplay === undefined) delete process.env.DISPLAY
      else process.env.DISPLAY = prevDisplay
    }
  })

  it('offers guided setup help for installed-not-loaded, discovery-only, and loaded-disabled states only', () => {
    const installedNotLoaded = readyStatus({
      available: true,
      hyprlandPluginState: 'installed_not_loaded',
      limitations: [hyprlandPluginLimitation('installed_not_loaded')!],
      summary: 'Ready (SDK 0.56.4 · wayland+xwayland · AT-SPI ready · capture ready · Hyprland plugin installed, not loaded)',
    })
    const helpNotLoaded = computerSetupHelp(installedNotLoaded)
    expect(helpNotLoaded).not.toBeNull()
    expect(helpNotLoaded?.label).toBe(COMPUTER_SETUP_HELP_LABEL)
    expect(helpNotLoaded?.state).toBe('installed_not_loaded')
    expect(helpNotLoaded?.prompt).toContain('installed_not_loaded')
    expect(helpNotLoaded?.prompt).toContain(installedNotLoaded.summary)
    expect(helpNotLoaded?.prompt).toContain(OMARCHY_ACTIVATION_GUIDE)
    expect(helpNotLoaded?.prompt).toContain('Check the current state on this host')
    expect(helpNotLoaded?.prompt).toContain('Ask for my confirmation before applying')
    expect(helpNotLoaded?.prompt).toContain('verify the Computer Use / Hyprland plugin status again')

    const discoveryOnlyStatus = readyStatus({
      available: true,
      hyprlandPluginState: 'loaded_discovery_only',
      limitations: [hyprlandPluginLimitation('loaded_discovery_only')!],
      summary: 'Ready (SDK 0.56.4 · wayland+xwayland · AT-SPI ready · capture ready · Hyprland plugin loaded. Background input unavailable.)',
    })
    const helpDiscovery = computerSetupHelp(discoveryOnlyStatus)
    expect(helpDiscovery).not.toBeNull()
    expect(helpDiscovery?.label).toBe('Ask Milo for help')
    expect(helpDiscovery?.state).toBe('loaded_discovery_only')
    expect(helpDiscovery?.prompt).toContain('loaded_discovery_only')
    expect(helpDiscovery?.prompt).toContain('Hyprland plugin loaded. Background input unavailable.')
    expect(helpDiscovery?.prompt).toContain('current Omarchy channel')
    expect(helpDiscovery?.prompt).not.toContain('plugin:cua:enabled')
    expect(withComputerSetupHelp(discoveryOnlyStatus).setupHelp).toEqual(helpDiscovery)

    const loadedDisabled = readyStatus({
      available: true,
      hyprlandPluginState: 'loaded_disabled',
      limitations: [hyprlandPluginLimitation('loaded_disabled')!],
      summary: 'Ready (SDK 0.56.4 · wayland+xwayland · AT-SPI ready · capture ready · Hyprland plugin loaded, input disabled)',
    })
    const helpDisabled = computerSetupHelp(loadedDisabled)
    expect(helpDisabled).not.toBeNull()
    expect(helpDisabled?.label).toBe('Ask Milo for help')
    expect(helpDisabled?.state).toBe('loaded_disabled')
    expect(helpDisabled?.prompt).toContain('loaded_disabled')
    expect(helpDisabled?.prompt).toContain('plugin:cua:enabled')
    expect(helpDisabled?.prompt).toContain(OMARCHY_ACTIVATION_GUIDE)
    expect(withComputerSetupHelp(loadedDisabled).setupHelp).toEqual(helpDisabled)

    const ready = readyStatus({
      hyprlandPluginState: 'input_available',
      inputModes: { accessibility: true, windowScopedPointer: true, xsendEvent: false, hyprlandPlugin: true },
      summary: 'Ready (SDK 0.56.4 · wayland+xwayland · AT-SPI ready · capture ready · Hyprland input ready)',
    })
    expect(computerSetupHelp(ready)).toBeNull()
    expect(withComputerSetupHelp(ready).setupHelp).toBeNull()
    expect(computerSetupUnavailableReply(ready)).toContain('already ready')

    const nonHyprland = readyStatus({ hyprlandPluginState: 'not_applicable' })
    expect(computerSetupHelp(nonHyprland)).toBeNull()
    expect(computerSetupUnavailableReply(nonHyprland)).toContain('Hyprland Linux host')

    expect(computerSetupHelp(readyStatus({ hyprlandPluginState: undefined }))).toBeNull()
    expect(computerSetupHelp(readyStatus({ hyprlandPluginState: 'not_installed' }))).toBeNull()
    expect(computerSetupHelp(readyStatus({ hyprlandPluginState: 'unverified' }))).toBeNull()
    expect(computerSetupHelp(null)).toBeNull()

    // Incompatible ABI, unsupported input protocol, and stopped transport must never suggest enabling plugin:cua:enabled.
    for (const [state, expectedSnippet] of [
      ['loaded_abi_mismatch', 'ABI does not match'],
      ['loaded_unsupported_protocol', 'protocol'],
      ['loaded_transport_stopped', 'transport is stopped'],
      ['unverified', 'could not be verified'],
    ] as const) {
      const limitation = hyprlandPluginLimitation(state)!
      const st = readyStatus({
        hyprlandPluginState: state,
        limitations: [limitation],
        summary: `Ready (SDK 0.56.4 · wayland+xwayland · AT-SPI ready · capture ready · ${hyprlandPluginSummaryTag(state)})`,
      })
      expect(computerSetupHelp(st)).toBeNull()
      expect(limitation).toContain(expectedSnippet)
      expect(limitation).not.toContain('plugin:cua:enabled')
      expect(limitation).not.toContain('reload')
      const reply = computerSetupUnavailableReply(st)
      expect(reply).toContain(expectedSnippet)
      expect(reply).not.toContain('plugin:cua:enabled')
      expect(reply).not.toContain('reload')
    }
  })

  it('delivers specific user-facing refusal guidance without plugin:cua:enabled for ABI mismatch, protocol mismatch, and stopped transport', async () => {
    for (const [state, expectedSnippet] of [
      ['loaded_abi_mismatch', 'ABI does not match'],
      ['loaded_unsupported_protocol', 'protocol other than v3'],
      ['loaded_transport_stopped', 'transport is stopped'],
      ['unverified', 'could not be verified'],
    ] as const) {
      const manager = new ComputerManager(
        makeFakeAdapter({
          probe: async () =>
            readyStatus({
              hyprlandPluginState: state,
              inputModes: {
                accessibility: true,
                windowScopedPointer: false,
                xsendEvent: false,
                hyprlandPlugin: false,
              },
              limitations: [hyprlandPluginLimitation(state)!],
              summary: `Ready (SDK 0.56.4 · wayland+xwayland · AT-SPI ready · capture ready · ${hyprlandPluginSummaryTag(state)})`,
            }),
        }),
      )
      const opened = await manager.openWindow({
        turnId: `turn-${state}`,
        expectedWindow: sampleWindow(),
        visionConfirmed: true,
      })
      expect(opened.ok).toBe(true)
      const captureId = opened.ok ? opened.observation.snapshot.captureId : ''
      const plan = await manager.planAction(`turn-${state}`, {
        action: 'click',
        x: 10,
        y: 10,
        captureId,
      })
      expect(plan.ok).toBe(false)
      if (!plan.ok) {
        expect(plan.error).toContain(expectedSnippet)
        expect(plan.error).not.toContain('plugin:cua:enabled')
        expect(plan.error).not.toContain('reload')
      }
    }
  })

  it('hydrates Linux display variables from systemctl --user show-environment when unset', async () => {
    const keys = [
      'WAYLAND_DISPLAY',
      'DISPLAY',
      'HYPRLAND_INSTANCE_SIGNATURE',
      'XDG_RUNTIME_DIR',
      'DBUS_SESSION_BUS_ADDRESS',
      'XDG_CURRENT_DESKTOP',
      'XDG_SESSION_TYPE',
    ] as const
    const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
    for (const k of keys) delete process.env[k]

    try {
      const adapter = new CuaDriverAdapter({
        platform: 'linux',
        fileExists: () => false,
        readDir: () => [],
        runCommand: async (file, args) => {
          if (file === 'systemctl' && args.join(' ') === '--user show-environment') {
            return {
              stdout: [
                'HOME=/home/leo',
                'WAYLAND_DISPLAY=wayland-1',
                'DISPLAY=:0',
                'HYPRLAND_INSTANCE_SIGNATURE=sig-from-systemd',
                'XDG_RUNTIME_DIR=/run/user/1000',
              ].join('\n'),
              stderr: '',
            }
          }
          throw new Error(`unexpected command: ${file}`)
        },
      })

      const status = await adapter.probe()
      expect(process.env.WAYLAND_DISPLAY).toBe('wayland-1')
      expect(process.env.DISPLAY).toBe(':0')
      expect(process.env.HYPRLAND_INSTANCE_SIGNATURE).toBe('sig-from-systemd')
      expect(process.env.XDG_RUNTIME_DIR).toBe('/run/user/1000')
      expect(status.displayServer).toBe('wayland+xwayland')
      expect(status.reason ?? '').not.toContain('WAYLAND_DISPLAY and DISPLAY are both unset')
      await adapter.close()
    } finally {
      for (const k of keys) {
        if (prev[k] === undefined) delete process.env[k]
        else process.env[k] = prev[k]
      }
    }
  })

  it('falls back to runtime socket discovery when systemctl --user show-environment fails', async () => {
    const keys = [
      'WAYLAND_DISPLAY',
      'DISPLAY',
      'HYPRLAND_INSTANCE_SIGNATURE',
      'XDG_RUNTIME_DIR',
      'DBUS_SESSION_BUS_ADDRESS',
      'XDG_CURRENT_DESKTOP',
      'XDG_SESSION_TYPE',
    ] as const
    const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
    for (const k of keys) delete process.env[k]
    process.env.XDG_RUNTIME_DIR = '/run/user/1000'

    try {
      const adapter = new CuaDriverAdapter({
        platform: 'linux',
        fileExists: (p) =>
          p === '/run/user/1000/bus' || p === '/run/user/1000/hypr/sig-from-sock/.socket.sock',
        readDir: (dir) => {
          if (dir === '/run/user/1000') return ['wayland-1.lock', 'wayland-1', 'bus', 'hypr']
          if (dir === '/run/user/1000/hypr') return ['sig-from-sock']
          return []
        },
        runCommand: async () => {
          throw new Error('systemctl unavailable')
        },
      })

      const status = await adapter.probe()
      expect(process.env.WAYLAND_DISPLAY).toBe('wayland-1')
      expect(process.env.DBUS_SESSION_BUS_ADDRESS).toBe('unix:path=/run/user/1000/bus')
      expect(process.env.HYPRLAND_INSTANCE_SIGNATURE).toBe('sig-from-sock')
      expect(status.displayServer).toBe('wayland')
      await adapter.close()
    } finally {
      for (const k of keys) {
        if (prev[k] === undefined) delete process.env[k]
        else process.env[k] = prev[k]
      }
    }
  })

  it('reports no active desktop display when neither env, systemd, nor sockets exist', async () => {
    const keys = [
      'WAYLAND_DISPLAY',
      'DISPLAY',
      'HYPRLAND_INSTANCE_SIGNATURE',
      'XDG_RUNTIME_DIR',
      'DBUS_SESSION_BUS_ADDRESS',
      'XDG_CURRENT_DESKTOP',
      'XDG_SESSION_TYPE',
    ] as const
    const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
    for (const k of keys) delete process.env[k]

    try {
      const adapter = new CuaDriverAdapter({
        platform: 'linux',
        fileExists: () => false,
        readDir: () => [],
        runCommand: async () => {
          throw new Error('systemctl unavailable')
        },
      })

      const status = await adapter.probe()
      expect(status.available).toBe(false)
      expect(status.displayServer).toBe('none')
      expect(status.reason).toBe('No active desktop display found (WAYLAND_DISPLAY and DISPLAY are both unset).')
    } finally {
      for (const k of keys) {
        if (prev[k] === undefined) delete process.env[k]
        else process.env[k] = prev[k]
      }
    }
  })

  it('announces input limitations in computer_open and supports foreground delivery_mode in computer_act', async () => {
    const adapter = makeFakeAdapter({
      probe: async () =>
        readyStatus({
          hyprlandPluginState: 'loaded_discovery_only',
          inputModes: { accessibility: true, windowScopedPointer: false, xsendEvent: false, hyprlandPlugin: false },
          limitations: ['Hyprland plugin loaded. Background input unavailable. This module only announces discovery support.'],
          summary: 'Ready (discovery only)',
        }),
    })
    const clickCoordsSpy = vi.spyOn(adapter, 'clickCoordinates')
    const pressKeySpy = vi.spyOn(adapter, 'pressKey')
    const manager = new ComputerManager(adapter)
    const registry = createToolRegistry({ computer: manager })
    const openTool = registry.get('computer_open')!
    const actTool = registry.get('computer_act')!
    const ctx = {
      cwd: process.cwd(),
      surface: 'cli' as const,
      turnId: 'turn-fg',
      visionConfirmed: true,
      computer: manager,
      signal: new AbortController().signal,
    }

    const openRes = await openTool.execute({ windowId: '94321041156240' }, ctx)
    expect(openRes.isError).toBeUndefined()
    expect(openRes.content).toContain('Input limitations:')
    expect(openRes.content).toContain('Background input unavailable')

    // Pixel click in background is still rejected when background pointer routing is unavailable.
    const bgPlanned = await manager.planAction('turn-fg', {
      action: 'click',
      x: 50,
      y: 40,
      captureId: 's1',
    })
    expect(bgPlanned.ok).toBe(false)

    // Foreground pixel click is allowed and clearly labeled in the approval summary.
    const fgPlanned = await manager.planAction('turn-fg', {
      action: 'click',
      x: 50,
      y: 40,
      captureId: 's1',
      deliveryMode: 'foreground',
    })
    expect(fgPlanned.ok).toBe(true)
    if (fgPlanned.ok) {
      expect(fgPlanned.summary).toContain('foreground — brings window forward')
    }

    const clickRes = await actTool.execute(
      { action: 'click', x: 50, y: 40, capture_id: 's1', delivery_mode: 'foreground' },
      ctx,
    )
    expect(clickRes.isError).toBe(false)
    expect(clickCoordsSpy).toHaveBeenCalledWith(
      expect.objectContaining({ windowId: '94321041156240' }),
      50,
      40,
      's1',
      expect.objectContaining({ deliveryMode: 'foreground' }),
      ctx.signal,
    )

    const pressRes = await actTool.execute(
      { action: 'press', key: ',', modifiers: ['ctrl'], delivery_mode: 'foreground' },
      ctx,
    )
    expect(pressRes.isError).toBe(false)
    expect(pressKeySpy).toHaveBeenCalledWith(
      expect.objectContaining({ windowId: '94321041156240' }),
      ',',
      ['ctrl'],
      ctx.signal,
      { deliveryMode: 'foreground' },
    )
  })

  it('retries unavailable startup probes, rejects partial scroll coordinates, and handles foreground typing fallback and approval denial', async () => {
    let available = false
    const setElementValue = vi.fn(async (): Promise<ComputerActionOutcome> => ({
      effect: 'refused',
      completion: 'not_started',
      route: 'accessibility',
      summary: 'set_value unsupported',
      uncertain: false,
    }))
    const adapter = makeFakeAdapter({
      probe: async () =>
        available
          ? readyStatus()
          : {
              available: false,
              platform: 'linux',
              sdkVersion: null,
              displayServer: 'none',
              waylandEnabled: false,
              atspiAvailable: false,
              screenCaptureAvailable: false,
              inputModes: { accessibility: false, windowScopedPointer: false, xsendEvent: false, hyprlandPlugin: false },
              limitations: ['Display not ready yet'],
              reason: 'Display not ready yet',
              summary: 'Unavailable',
            },
      setElementValue,
    })
    const clickElSpy = vi.spyOn(adapter, 'clickElement')
    const typeTextSpy = vi.spyOn(adapter, 'typeText')
    const manager = new ComputerManager(adapter)

    // Startup probe fails temporarily, then recovers without needing { fresh: true }.
    const firstProbe = await manager.probe()
    expect(firstProbe.available).toBe(false)
    available = true
    const secondProbe = await manager.probe()
    expect(secondProbe.available).toBe(true)

    const registry = createToolRegistry({ computer: manager })
    const openTool = registry.get('computer_open')!
    const actTool = registry.get('computer_act')!
    const ctx = {
      cwd: process.cwd(),
      surface: 'cli' as const,
      turnId: 'turn-fg-2',
      visionConfirmed: true,
      computer: manager,
      signal: new AbortController().signal,
    }

    await openTool.execute({ windowId: '94321041156240' }, ctx)

    // Partial scroll coordinates must be rejected before dispatch.
    const partialScroll = await manager.planAction('turn-fg-2', {
      action: 'scroll',
      x: 50,
      direction: 'down',
    })
    expect(partialScroll.ok).toBe(false)

    // Background typing still refuses when set_value is unsupported and focusElement is absent.
    const bgType = await actTool.execute({ action: 'type', ref: 'c3', text: 'hello' }, ctx)
    expect(bgType.isError).toBe(true)
    expect(clickElSpy).not.toHaveBeenCalled()
    expect(typeTextSpy).not.toHaveBeenCalled()

    // Re-snapshot because act expired refs, then test foreground typing fallback.
    const snapRes = await registry.get('computer_snapshot')!.execute({}, ctx)
    const inputRef = snapRes.content.match(/(c\d+) text box/)?.[1]
    expect(inputRef).toBeTruthy()
    const fgType = await actTool.execute(
      { action: 'type', ref: inputRef!, text: 'hello', delivery_mode: 'foreground' },
      ctx,
    )
    expect(fgType.isError).toBe(false)
    expect(clickElSpy).toHaveBeenCalledWith(
      expect.objectContaining({ windowId: '94321041156240' }),
      'tok-input-3',
      { deliveryMode: 'foreground' },
      ctx.signal,
    )
    expect(typeTextSpy).toHaveBeenCalledWith(
      expect.objectContaining({ windowId: '94321041156240' }),
      'hello',
      ctx.signal,
      { deliveryMode: 'foreground' },
    )

    // Uncertain foreground focus click must stop before typing.
    typeTextSpy.mockClear()
    clickElSpy.mockResolvedValueOnce({
      effect: 'unverifiable',
      completion: 'unknown',
      route: 'accessibility',
      summary: 'uncertain click',
      uncertain: true,
    })
    const snapRes2 = await registry.get('computer_snapshot')!.execute({}, ctx)
    const inputRef2 = snapRes2.content.match(/(c\d+) text box/)?.[1]
    expect(inputRef2).toBeTruthy()
    const uncertainFgType = await actTool.execute(
      { action: 'type', ref: inputRef2!, text: 'secret', delivery_mode: 'foreground' },
      ctx,
    )
    expect(uncertainFgType.content).toContain('Stopped before typing')
    expect(typeTextSpy).not.toHaveBeenCalled()

    // Approval denial in Ask mode prevents foreground execution.
    const messages: Message[] = [{ role: 'user', content: [{ type: 'text', text: 'press ctrl+comma' }] }]
    const provider = scriptedProvider([
      () => [
        { type: 'tool-call', id: 'call-open', name: 'computer_open', args: { windowId: '94321041156240' } },
        { type: 'done', finishReason: 'tool_calls' },
      ],
      () => [
        {
          type: 'tool-call',
          id: 'call-press',
          name: 'computer_act',
          args: { action: 'press', key: ',', modifiers: ['ctrl'], delivery_mode: 'foreground' },
        },
        { type: 'done', finishReason: 'tool_calls' },
      ],
      () => [
        { type: 'text', delta: 'Cancelled.' },
        { type: 'done', finishReason: 'stop' },
      ],
    ])
    const ask = vi.fn(async (req: { tool: string }) => {
      askCount += 1
      if (req.tool === 'computer_open') return { allowed: true }
      return { allowed: false }
    })
    const pressSpy = vi.spyOn(adapter, 'pressKey')
    let askCount = 0
    for await (const _ of runAgent({
      provider,
      model: 'fake',
      messages,
      tools: registry.specs(),
      registry,
      permission: { policy: new DefaultPermissionPolicy({ mode: 'ask' }), ask },
      context: {
        cwd: process.cwd(),
        turnId: 'turn-fg-deny',
        computer: manager,
        computerAllowed: true,
        visionConfirmed: true,
        signal: new AbortController().signal,
      },
    })) {
      // drain
    }
    expect(askCount).toBe(2)
    expect(ask).toHaveBeenCalledTimes(2)
    expect(pressSpy).not.toHaveBeenCalled()
  })

  it('groups consecutive computer_* tool calls (2+) while keeping single calls and other tools flat', () => {
    const items = [
      { name: 'web_search', id: 1 },
      { name: 'computer_list', id: 2 },
      { name: 'computer_open', id: 3 },
      { name: 'computer_act', id: 4 },
      { name: 'shell_command', id: 5 },
      { name: 'computer_snapshot', id: 6 },
    ]
    const grouped = groupComputerRuns(items, (i) => i.name)
    expect(grouped).toEqual([
      { kind: 'single', item: { name: 'web_search', id: 1 } },
      {
        kind: 'computer-group',
        items: [
          { name: 'computer_list', id: 2 },
          { name: 'computer_open', id: 3 },
          { name: 'computer_act', id: 4 },
        ],
      },
      { kind: 'single', item: { name: 'shell_command', id: 5 } },
      { kind: 'single', item: { name: 'computer_snapshot', id: 6 } },
    ])
  })

  it('executes batched computer_act steps in one round-trip with a single final snapshot and redacts step text', async () => {
    const adapter = makeFakeAdapter()
    const manager = new ComputerManager(adapter)
    const registry = createToolRegistry({ computer: manager })

    const openTool = registry.get('computer_open')!
    const actTool = registry.get('computer_act')!
    const ctx = {
      cwd: process.cwd(),
      turnId: 'turn-batch-ok',
      computer: manager,
      computerAllowed: true,
      visionConfirmed: true,
      signal: new AbortController().signal,
    }

    await openTool.execute({ windowId: '94321041156240' }, ctx)
    // One initial snapshot from open; batched act should add only one more snapshot at the end.
    expect(adapter.getWindowState).toHaveBeenCalledTimes(1)

    const res = await actTool.execute(
      {
        steps: [
          { action: 'click', ref: 'c3' },
          { action: 'type', ref: 'c3', text: '2+2' },
          { action: 'press', key: 'Return' },
        ],
      },
      ctx,
    )

    expect(res.isError).toBeFalsy()
    expect(adapter.clickElement).toHaveBeenCalledTimes(1)
    expect(adapter.setElementValue).toHaveBeenCalledTimes(1)
    expect(adapter.pressKey).toHaveBeenCalledTimes(1)
    expect(adapter.getWindowState).toHaveBeenCalledTimes(2)
    expect(res.content).toContain('Batch (3/3 steps): confirmed')
    expect(res.content).toContain('1. click: confirmed')
    expect(res.content).toContain('2. type: confirmed')
    expect(res.content).toContain('3. press: confirmed')

    const sanitized = sanitizeToolArgsForPersistence('computer_act', {
      steps: [
        { action: 'click', ref: 'c1' },
        { action: 'type', ref: 'c3', text: 'TOP_SECRET_BATCH_TEXT' },
      ],
    }) as { steps: Array<Record<string, unknown>> }
    expect(sanitized.steps[1]?.text).toBe('[redacted, 21 chars]')
  })

  it('redacts verification values while preserving the remaining action arguments', () => {
    const args = {
      action: 'click',
      ref: 'c1',
      verify: { role: 'button', label_contains: 'private label', value_equals: 'private value', exists: true },
    }
    expect(sanitizeToolArgsForPersistence('computer_act', args)).toEqual({
      action: 'click',
      ref: 'c1',
      verify: { role: 'button', label_contains: '[redacted]', value_equals: '[redacted]', exists: true },
    })
    expect(args.verify.value_equals).toBe('private value')
  })

  it('stops batched computer_act early on refusal or uncertain delivery and validates batches upfront', async () => {
    const adapter = makeFakeAdapter({
      pressKey: async () => ({
        effect: 'refused',
        completion: 'not_started',
        route: 'hyprland-plugin',
        summary: 'Key injection refused.',
        uncertain: false,
        errorCode: 'unsupported_layout',
      }),
    })
    const manager = new ComputerManager(adapter)
    const registry = createToolRegistry({ computer: manager })
    const openTool = registry.get('computer_open')!
    const actTool = registry.get('computer_act')!
    const ctx = {
      cwd: process.cwd(),
      turnId: 'turn-batch-stop',
      computer: manager,
      computerAllowed: true,
      visionConfirmed: true,
      signal: new AbortController().signal,
    }

    await openTool.execute({ windowId: '94321041156240' }, ctx)

    // Upfront validation blocks password ref in batch before running any step.
    const plannedPw = await manager.planAction('turn-batch-stop', {
      steps: [
        { action: 'press', key: 'Tab' },
        { action: 'type', ref: 'c2', text: 'secret' },
      ],
    })
    expect(plannedPw.ok).toBe(false)
    if (!plannedPw.ok) expect(plannedPw.error).toContain('Step 2')

    // Step 2 refuses -> step 3 must not run, and fresh window state is still captured.
    const res = await actTool.execute(
      {
        steps: [
          { action: 'click', ref: 'c3' },
          { action: 'press', key: 'Return' },
          { action: 'type', ref: 'c3', text: 'never-typed' },
        ],
      },
      ctx,
    )
    expect(res.isError).toBe(true)
    expect(adapter.clickElement).toHaveBeenCalledTimes(1)
    expect(adapter.pressKey).toHaveBeenCalledTimes(1)
    expect(adapter.setElementValue).not.toHaveBeenCalled()
    expect(res.content).toContain('Batch (2/3 steps, stopped early): refused')
    expect(adapter.getWindowState).toHaveBeenCalledTimes(2)
  })

  it('skips redundant model images on healthy computer_act while preserving previewImage and honoring include_screenshot', async () => {
    const adapter = makeFakeAdapter()
    const manager = new ComputerManager(adapter)
    const registry = createToolRegistry({ computer: manager })
    const openTool = registry.get('computer_open')!
    const actTool = registry.get('computer_act')!
    const ctx = {
      cwd: process.cwd(),
      turnId: 'turn-a11y-first',
      computer: manager,
      computerAllowed: true,
      visionConfirmed: true,
      signal: new AbortController().signal,
    }

    const openRes = await openTool.execute({ windowId: '94321041156240' }, ctx)
    expect(openRes.images).toHaveLength(1)
    expect(openRes.previewImage?.data).toBe(FAKE_PNG_B64)

    // Healthy a11y tree + clean click -> no model images, but previewImage is preserved.
    const healthyAct = await actTool.execute({ action: 'click', ref: 'c1' }, ctx)
    expect(healthyAct.images).toBeUndefined()
    expect(healthyAct.previewImage?.data).toBe(FAKE_PNG_B64)

    // Explicit include_screenshot: true -> model receives image.
    const forcedAct = await actTool.execute({ action: 'click', ref: 'c4', include_screenshot: true }, ctx)
    expect(forcedAct.images).toHaveLength(1)
    expect(forcedAct.previewImage?.data).toBe(FAKE_PNG_B64)
  })

  it('runs computer_run with one upfront approval, lean context, and enforces safety and eligibility rules', async () => {
    expect(isComputerToolName('computer_run')).toBe(true)
    expect(toolDisplayName('computer_run')).toBe('Desktop task')
    expect(toolApprovalTitle('computer_run')).toBe('Allow desktop task')
    expect(approvalKey('computer_run', { goal: 'compute 2+2' }, process.cwd())).toBeNull()
    expect(toolDetail({ goal: 'compute 2+2' })).toBe('compute 2+2')
    expect(toolDetail({ steps: [{ action: 'click', ref: 'c1' }, { action: 'press', key: 'Return' }] })).toBe('2 steps: click, press')

    const adapter = makeFakeAdapter()
    const manager = new ComputerManager(adapter)
    const registry = createToolRegistry({ computer: manager })

    // Subagent and Plan mode must exclude computer_run.
    expect(isPlanTool(registry.get('computer_run'))).toBe(false)
    const planPolicy = withPlan(new DefaultPermissionPolicy({ mode: 'yolo' }))
    expect(await planPolicy.decide(registry.get('computer_run')!, {})).toBe('deny')

    const subagentPromptedTools: string[] = []
    await runSubagent({
      provider: {
        id: 'test',
        stream: async function* (req): AsyncIterable<StreamEvent> {
          subagentPromptedTools.push(...(req.tools?.map((t) => t.name) ?? []))
          yield { type: 'text', delta: 'done' }
          yield { type: 'done', finishReason: 'stop' }
        },
      },
      model: 'fake',
      registry,
      cwd: process.cwd(),
      signal: new AbortController().signal,
      input: { description: 'sub', prompt: 'hi' },
      context: {},
    })
    expect(subagentPromptedTools).not.toContain('computer_run')

    // Outer provider calls computer_open -> computer_run; inner provider executes batched computer_act -> stops.
    let callIdx = 0
    const seenSystems: string[] = []
    const ask = vi.fn(async () => ({ allowed: true }))
    const provider: Provider = {
      id: 'test',
      stream: async function* (req: ChatRequest): AsyncIterable<StreamEvent> {
        callIdx += 1
        seenSystems.push(req.system ?? '')
        if (callIdx === 1) {
          yield { type: 'tool-call', id: 'tc-open', name: 'computer_open', args: { windowId: '94321041156240' } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (callIdx === 2) {
          yield { type: 'tool-call', id: 'tc-run', name: 'computer_run', args: { goal: 'Type 2+2 and press Return', max_steps: 5 } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (callIdx === 3) {
          // Inside computer_run inner loop: only computer_snapshot and computer_act are exposed.
          const innerTools = (req.tools ?? []).map((t) => t.name)
          expect(innerTools).toEqual(['computer_snapshot', 'computer_act'])
          yield {
            type: 'tool-call',
            id: 'tc-inner-batch',
            name: 'computer_act',
            args: {
              steps: [
                { action: 'type', ref: 'c3', text: '2+2' },
                { action: 'press', key: 'Return' },
              ],
            },
          }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (callIdx === 4) {
          yield { type: 'text', delta: 'Typed 2+2 and pressed Return.' }
          yield { type: 'done', finishReason: 'stop' }
          return
        }
        yield { type: 'text', delta: 'Completed via computer_run.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }

    const messages: Message[] = [{ role: 'user', content: [{ type: 'text', text: 'Calculate 2+2' }] }]
    let finalDelta = ''
    for await (const ev of runAgent({
      provider,
      model: 'fake',
      system: 'Outer system prompt',
      tools: registry.specs(),
      registry,
      messages,
      permission: { policy: new DefaultPermissionPolicy({ mode: 'ask' }), ask },
      context: {
        cwd: process.cwd(),
        turnId: 'turn-computer-run',
        computer: manager,
        computerAllowed: true,
        visionConfirmed: true,
        signal: new AbortController().signal,
      },
    })) {
      if (ev.type === 'text-delta') finalDelta += ev.delta
    }

    // Only 2 prompts in Ask mode: one for computer_open and one upfront for computer_run.
    expect(ask).toHaveBeenCalledTimes(2)
    expect(adapter.setElementValue).toHaveBeenCalledTimes(1)
    expect(adapter.pressKey).toHaveBeenCalledTimes(1)
    expect(finalDelta).toBe('Completed via computer_run.')
    // Inner loop used its own lean system prompt, not the outer one.
    expect(seenSystems[2]).toContain('executing a single fixed desktop task')
    expect(seenSystems[2]).not.toContain('Outer system prompt')
  })

  it('enforces password safety, window-change revocation, and max_steps budget inside computer_run', async () => {
    let windowAlive = true
    const adapter = makeFakeAdapter({
      windows: () => (windowAlive ? [sampleWindow()] : []),
    })
    const manager = new ComputerManager(adapter)
    const registry = createToolRegistry({ computer: manager })

    let callIdx = 0
    const provider: Provider = {
      id: 'test',
      stream: async function* (): AsyncIterable<StreamEvent> {
        callIdx += 1
        if (callIdx === 1) {
          yield { type: 'tool-call', id: 'tc-open', name: 'computer_open', args: { windowId: '94321041156240' } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (callIdx === 2) {
          yield { type: 'tool-call', id: 'tc-run-budget', name: 'computer_run', args: { goal: 'Keep clicking', max_steps: 2 } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        // Inside computer_run (max_steps: 2): step 1 tries password field (blocked by ComputerManager), step 2 clicks valid button.
        if (callIdx === 3) {
          yield { type: 'tool-call', id: 'tc-pw', name: 'computer_act', args: { action: 'type', ref: 'c2', text: 'secret' } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (callIdx === 4) {
          // Simulate window closing after step 2.
          windowAlive = false
          yield { type: 'tool-call', id: 'tc-snap', name: 'computer_snapshot', args: {} }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'text', delta: 'Finished outer turn.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }

    const messages: Message[] = [{ role: 'user', content: [{ type: 'text', text: 'Test safety in computer_run' }] }]
    for await (const _ of runAgent({
      provider,
      model: 'fake',
      tools: registry.specs(),
      registry,
      messages,
      permission: { policy: new DefaultPermissionPolicy({ mode: 'yolo' }), ask: async () => ({ allowed: true }) },
      context: {
        cwd: process.cwd(),
        turnId: 'turn-run-safety',
        computer: manager,
        computerAllowed: true,
        visionConfirmed: false,
        signal: new AbortController().signal,
      },
    })) {
      // drain
    }

    expect(adapter.setElementValue).not.toHaveBeenCalled()
    expect(manager.boundWindow('turn-run-safety')).toBeNull()
    const runResultMsg = messages.find(
      (m) => m.role === 'tool' && m.content.some((p) => p.type === 'tool-result' && p.name === 'computer_run'),
    )
    const runPart = runResultMsg?.content.find((p) => p.type === 'tool-result' && p.name === 'computer_run')
    expect(runPart && runPart.type === 'tool-result' ? runPart.content : '').toContain('stopped_early')
  })

  it('blocks foreground escalation, enforces round budget, and handles cancellation in computer_run', async () => {
    const adapter = makeFakeAdapter()
    const manager = new ComputerManager(adapter)
    const registry = createToolRegistry({ computer: manager })

    let callIdx = 0
    const provider: Provider = {
      id: 'test',
      stream: async function* (): AsyncIterable<StreamEvent> {
        callIdx += 1
        if (callIdx === 1) {
          yield { type: 'tool-call', id: 'tc-open', name: 'computer_open', args: { windowId: '94321041156240' } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (callIdx === 2) {
          yield { type: 'tool-call', id: 'tc-run-bg', name: 'computer_run', args: { goal: 'Click submit', max_steps: 2, delivery_mode: 'background' } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        // Inside computer_run (background-only): tries to escalate to foreground.
        if (callIdx === 3) {
          yield { type: 'tool-call', id: 'tc-fg', name: 'computer_act', args: { action: 'click', ref: 'c1', delivery_mode: 'foreground' } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (callIdx === 4) {
          yield { type: 'text', delta: 'Foreground was blocked.' }
          yield { type: 'done', finishReason: 'stop' }
          return
        }
        if (callIdx === 5) {
          // Second run: exhausts round budget independently while window remains open.
          yield { type: 'tool-call', id: 'tc-run-budget', name: 'computer_run', args: { goal: 'Keep checking', max_steps: 1 } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (callIdx === 6) {
          yield { type: 'tool-call', id: 'tc-snap-1', name: 'computer_snapshot', args: {} }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'text', delta: 'Done.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }

    const messages: Message[] = [{ role: 'user', content: [{ type: 'text', text: 'Test foreground and budget' }] }]
    for await (const _ of runAgent({
      provider,
      model: 'fake',
      tools: registry.specs(),
      registry,
      messages,
      permission: { policy: new DefaultPermissionPolicy({ mode: 'yolo' }), ask: async () => ({ allowed: true }) },
      context: {
        cwd: process.cwd(),
        turnId: 'turn-run-fg-budget',
        computer: manager,
        computerAllowed: true,
        visionConfirmed: false,
        signal: new AbortController().signal,
      },
    })) {
      // drain
    }

    expect(adapter.clickElement).not.toHaveBeenCalled()
    const runResults = messages
      .filter((m) => m.role === 'tool')
      .flatMap((m) => m.content)
      .filter((p): p is Extract<Message['content'][number], { type: 'tool-result' }> => p.type === 'tool-result' && p.name === 'computer_run')
    expect(runResults).toHaveLength(2)
    expect(runResults[0]?.content).toContain('stopped_early (action refused or uncertain delivery)')
    expect(runResults[0]?.isError).toBe(true)
    expect(runResults[1]?.content).toContain('budget_exhausted (1 round limit reached)')
    expect(runResults[1]?.isError).toBe(true)
  })

  it('rejects targeting a different element after a click in the same batch and inherits batch delivery_mode', async () => {
    const adapter = makeFakeAdapter()
    const manager = new ComputerManager(adapter)
    const registry = createToolRegistry({ computer: manager })
    const openTool = registry.get('computer_open')!
    const actTool = registry.get('computer_act')!

    const ctx = {
      cwd: process.cwd(),
      turnId: 'turn-batch-stale',
      computerAllowed: true,
      visionConfirmed: false,
      signal: new AbortController().signal,
    }
    await openTool.execute({ windowId: '94321041156240' }, ctx)

    // Clicking c1 then typing into a DIFFERENT ref c3 is rejected because c1 may have changed the UI.
    const unsafePlan = await manager.planAction(
      ctx.turnId,
      {
        steps: [
          { action: 'click', ref: 'c1' },
          { action: 'type', ref: 'c3', text: 'hello' },
        ],
      },
      ctx.signal,
    )
    expect(unsafePlan.ok).toBe(false)
    if (!unsafePlan.ok) {
      expect(unsafePlan.error).toContain('after a click')
    }

    // Batch-level delivery_mode is inherited by steps and surfaced in the approval summary.
    const batchPlan = await manager.planAction(
      ctx.turnId,
      {
        steps: [
          { action: 'press', key: 'Tab', deliveryMode: 'foreground' },
          { action: 'press', key: 'Return', deliveryMode: 'foreground' },
        ],
      },
      ctx.signal,
    )
    expect(batchPlan.ok).toBe(true)
    if (batchPlan.ok) {
      expect(batchPlan.summary).toContain('includes foreground')
    }

    const res = await actTool.execute(
      {
        delivery_mode: 'foreground',
        steps: [
          { action: 'press', key: 'Tab' },
          { action: 'press', key: 'Return' },
        ],
      },
      ctx,
    )
    expect(res.isError).toBeFalsy()
    expect(adapter.pressKey).toHaveBeenCalledWith(
      expect.anything(),
      'Tab',
      undefined,
      expect.anything(),
      { deliveryMode: 'foreground' },
    )
  })

  it('tolerates leading dirty-indicator title drift on a bound window while rejecting real title changes', async () => {
    let currentTitle = '* note.md - Write'
    const adapter = makeFakeAdapter({
      listWindows: async () => [sampleWindow({ appName: 'omawrite', title: currentTitle })],
      getWindowState: async (win) => ({
        snapshotId: 's-dirty',
        pid: win.pid,
        windowId: win.windowId,
        appName: win.appName,
        windowTitle: currentTitle,
        elements: [
          {
            role: 'text',
            label: 'Editor',
            value: '',
            enabled: true,
            depth: 0,
            elementIndex: 0n,
            elementToken: 'tok-editor',
            actions: ['set-text'],
          },
        ],
        degraded: false,
        truncated: false,
      }),
    })
    const manager = new ComputerManager(adapter)
    const turnId = 'turn-dirty-title'
    const opened = await manager.openWindow({
      turnId,
      expectedWindow: sampleWindow({ appName: 'omawrite', title: '* note.md - Write' }),
      visionConfirmed: false,
    })
    expect(opened.ok).toBe(true)

    // Stage an action while the title still has the dirty marker, then auto-save clears it.
    const planned = await manager.planAction(turnId, {
      action: 'type',
      ref: 'c1',
      text: 'hello',
      captureId: 's-dirty',
    })
    expect(planned.ok).toBe(true)
    if (!planned.ok) return
    manager.stagePendingAction(turnId, planned)

    currentTitle = 'note.md - Write'
    const savedAct = await manager.act({
      turnId,
      input: { action: 'type', ref: 'c1', text: 'hello', captureId: 's-dirty' },
      visionConfirmed: false,
    })
    expect(savedAct.ok).toBe(true)
    if (savedAct.ok) {
      expect(savedAct.result.window.title).toBe('note.md - Write')
    }

    // A real document/tab switch while approval is pending is still rejected.
    const nextPlan = await manager.planAction(turnId, {
      action: 'type',
      ref: 'c2',
      text: 'world',
      captureId: 's-dirty',
    })
    expect(nextPlan.ok).toBe(true)
    if (!nextPlan.ok) return
    manager.stagePendingAction(turnId, nextPlan)

    currentTitle = 'other.md - Write'
    const switchedAct = await manager.act({
      turnId,
      input: { action: 'type', ref: 'c2', text: 'world', captureId: 's-dirty' },
      visionConfirmed: false,
    })
    expect(switchedAct.ok).toBe(false)
    if (!switchedAct.ok) {
      expect(switchedAct.error).toContain('Authorized window changed while approval was pending')
    }
  })

  it('clarifies in Input limitations that AT-SPI direct type on an editable ref works in the background', async () => {
    const adapter = makeFakeAdapter({
      probe: async () =>
        readyStatus({
          hyprlandPluginState: 'loaded_discovery_only',
          atspiAvailable: true,
          inputModes: { accessibility: true, windowScopedPointer: false, xsendEvent: false, hyprlandPlugin: false },
          limitations: ['Hyprland plugin loaded. Background input unavailable.'],
          summary: 'Ready (discovery only)',
        }),
    })
    const manager = new ComputerManager(adapter)
    const registry = createToolRegistry({ computer: manager })
    const openTool = registry.get('computer_open')!
    const ctx = {
      cwd: process.cwd(),
      surface: 'cli' as const,
      turnId: 'turn-atspi-note',
      visionConfirmed: false,
      computer: manager,
      signal: new AbortController().signal,
    }

    const openRes = await openTool.execute({ windowId: '94321041156240' }, ctx)
    expect(openRes.isError).toBeUndefined()
    expect(openRes.content).toContain('Input limitations:')
    expect(openRes.content).toContain('direct `type` on an editable `ref` works in the background without foreground permission')
    expect(openRes.content).toContain('only synthetic key/pointer input requires the Hyprland input plugin or approved `foreground` delivery')
  })

  it('strips the misleading focus hint on foreground unsupported_layout refusals and tells computer_run to fall back to UI controls', async () => {
    let innerSystemPrompt = ''
    const adapter = makeFakeAdapter({
      pressKey: async () => ({
        effect: 'refused',
        completion: 'not_started',
        route: 'global_input',
        summary: 'Key injection refused.',
        uncertain: false,
        errorCode: 'foreground_unavailable',
        error:
          "foreground_unavailable (unsupported_layout): unsupported_layout\nNext: The window could not be brought forward, so nothing was sent. List the app's windows, check the window still exists, then retry or act by element instead.",
      }),
    })
    const manager = new ComputerManager(adapter)
    const registry = createToolRegistry({ computer: manager })
    const openTool = registry.get('computer_open')!
    const ctx = {
      cwd: process.cwd(),
      turnId: 'turn-unsupported-layout',
      computer: manager,
      computerAllowed: true,
      visionConfirmed: false,
      signal: new AbortController().signal,
    }
    const openRes = await openTool.execute({ windowId: '94321041156240' }, ctx)
    expect(openRes.isError).toBeUndefined()

    const actRes = await manager.act({
      turnId: 'turn-unsupported-layout',
      input: { action: 'press', key: 'h', modifiers: ['ctrl'], deliveryMode: 'foreground' },
      visionConfirmed: false,
    })
    expect(actRes.ok).toBe(true)
    if (actRes.ok) {
      expect(actRes.result.outcome.effect).toBe('refused')
      expect(actRes.result.outcome.error).toBe('foreground_unavailable (unsupported_layout): unsupported_layout')
      expect(actRes.result.outcome.error).not.toContain('could not be brought forward')
      expect(actRes.result.outcome.hint).toContain('Prefer clicking UI controls with delivery_mode:"foreground" or AT-SPI element refs.')
    }

    let callIdx = 0
    const fakeProvider: Provider = {
      id: 'fake',
      stream: async function* (req: ChatRequest): AsyncIterable<StreamEvent> {
        callIdx += 1
        if (callIdx === 1) {
          yield { type: 'tool-call', id: 'tc-run-ul', name: 'computer_run', args: { goal: 'Open hidden files', delivery_mode: 'foreground' } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (callIdx === 2) {
          innerSystemPrompt = req.system ?? ''
          yield { type: 'text', delta: 'Stopped.' }
          yield { type: 'done', finishReason: 'stop' }
          return
        }
        yield { type: 'text', delta: 'Done.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    for await (const _ev of runAgent({
      provider: fakeProvider,
      model: 'fake',
      system: 'Outer system prompt',
      tools: registry.specs(),
      registry,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Open hidden files' }] }],
      permission: { policy: new DefaultPermissionPolicy({ mode: 'yolo' }), ask: async () => ({ allowed: true }) },
      context: ctx,
    })) {
      // drain
    }
    expect(innerSystemPrompt).toContain('unsupported_layout')
    expect(innerSystemPrompt).toContain('fall back to clicking UI controls / AT-SPI element refs')
  })

  it('falls back to Hyprland send_shortcut on unsupported_layout and skips the SDK on subsequent foreground key presses', async () => {
    const formatted = formatHyprlandShortcutArgs('94356121998624', 'h', ['ctrl'])
    expect(formatted).toEqual({
      ok: true,
      luaArg: 'hl.dsp.send_shortcut({ mods = "CTRL", key = "h", window = "address:0x55d0ff225520" })',
      label: 'CTRL+h',
    })
    expect(formatHyprlandShortcutArgs('bad-id', 'h', ['ctrl']).ok).toBe(false)
    expect(formatHyprlandShortcutArgs('94356121998624', 'h', ['bogus']).ok).toBe(false)
    expect(formatHyprlandShortcutArgs('94356121998624', '"); os.execute("x', ['ctrl']).ok).toBe(false)

    const sdkPress = vi.fn(async () => ({
      effect: 'refused' as const,
      completion: 'not_started' as const,
      route: 'global_input',
      summary: 'Key injection refused.',
      uncertain: false,
      errorCode: 'foreground_unavailable',
      error: 'foreground_unavailable (unsupported_layout): unsupported_layout',
    }))
    const fallbackPress = vi.fn(async (_win: DiscoveredWindow, key: string, modifiers?: string[]): Promise<{ ok: true; outcome: ComputerActionOutcome }> => ({
      ok: true as const,
      outcome: {
        effect: 'confirmed' as const,
        completion: 'completed' as const,
        route: 'hyprland_send_shortcut',
        summary: `Sent ${[...(modifiers ?? []), key].join('+')} via Hyprland.`,
        uncertain: false,
      },
    }))

    const manager = new ComputerManager(makeFakeAdapter({ pressKey: sdkPress }), {
      hyprlandFallbackAvailable: () => true,
      sendHyprlandShortcut: fallbackPress,
    })
    const registry = createToolRegistry({ computer: manager })
    const ctx = {
      cwd: process.cwd(),
      turnId: 'turn-hl-shortcut-cache',
      computer: manager,
      computerAllowed: true,
      visionConfirmed: false,
      signal: new AbortController().signal,
    }
    const openRes = await registry.get('computer_open')!.execute({ windowId: '94321041156240' }, ctx)
    expect(openRes.isError).toBeUndefined()

    // First press hits the SDK, sees unsupported_layout, remembers it, and succeeds via fallback.
    const first = await manager.act({
      turnId: ctx.turnId,
      input: { action: 'press', key: 'h', modifiers: ['ctrl'], deliveryMode: 'foreground' },
      visionConfirmed: false,
    })
    expect(first.ok).toBe(true)
    if (first.ok) {
      expect(first.result.outcome.effect).toBe('confirmed')
      expect(first.result.outcome.route).toBe('hyprland_send_shortcut')
    }
    expect(sdkPress).toHaveBeenCalledTimes(1)
    expect(fallbackPress).toHaveBeenCalledTimes(1)

    // Second press goes straight to Hyprland send_shortcut without calling the SDK again.
    const second = await manager.act({
      turnId: ctx.turnId,
      input: { action: 'press', key: 'l', modifiers: ['ctrl'], deliveryMode: 'foreground' },
      visionConfirmed: false,
    })
    expect(second.ok).toBe(true)
    if (second.ok) {
      expect(second.result.outcome.effect).toBe('confirmed')
      expect(second.result.outcome.route).toBe('hyprland_send_shortcut')
    }
    expect(sdkPress).toHaveBeenCalledTimes(1)
    expect(fallbackPress).toHaveBeenCalledTimes(2)

    fallbackPress.mockResolvedValueOnce({
      ok: true,
      outcome: {
        effect: 'unverifiable',
        completion: 'unknown',
        route: 'hyprland_send_shortcut',
        summary: 'Shortcut delivery could not be verified.',
        error: 'hyprctl timed out',
        uncertain: true,
      },
    })
    const timedOut = await manager.act({
      turnId: ctx.turnId,
      input: { action: 'press', key: 'k', modifiers: ['ctrl'], deliveryMode: 'foreground' },
      visionConfirmed: false,
    })
    expect(timedOut.ok && timedOut.result.outcome.completion).toBe('unknown')
    expect(sdkPress).toHaveBeenCalledTimes(1)
    expect(fallbackPress).toHaveBeenCalledTimes(3)

    const nextCtx = { ...ctx, turnId: 'turn-hl-new-lease' }
    expect((await registry.get('computer_open')!.execute({ windowId: '94321041156240' }, nextCtx)).isError).toBeUndefined()
    const next = await manager.act({
      turnId: nextCtx.turnId,
      input: { action: 'press', key: 'j', modifiers: ['ctrl'], deliveryMode: 'foreground' },
      visionConfirmed: false,
    })
    expect(next.ok && next.result.outcome.route).toBe('hyprland_send_shortcut')
    expect(sdkPress).toHaveBeenCalledTimes(2)
    expect(fallbackPress).toHaveBeenCalledTimes(4)
  })

  it('does not mark computer_run stopped_early on clean unverifiable accessibility clicks, while still stopping on synthetic_events errors', async () => {
    const clickClean = vi.fn(async () => ({
      effect: 'unverifiable' as const,
      completion: 'unknown' as const,
      route: 'accessibility',
      summary: 'Clicked element [7].',
      uncertain: true,
    }))
    const clickBusy = vi.fn(async () => ({
      effect: 'unverifiable' as const,
      completion: 'unknown' as const,
      route: 'synthetic_events',
      summary: 'Click delivery unknown.',
      uncertain: true,
      errorCode: 'foreground_unavailable',
      error: 'foreground_unavailable (primary_target_busy): foreground_primary_binding',
    }))

    const runCase = async (clickElement: typeof clickClean) => {
      const manager = new ComputerManager(makeFakeAdapter({ clickElement }))
      const registry = createToolRegistry({ computer: manager })
      const ctx = {
        cwd: process.cwd(),
        turnId: `turn-unverifiable-${Math.random().toString(36).slice(2)}`,
        computer: manager,
        computerAllowed: true,
        visionConfirmed: false,
        signal: new AbortController().signal,
      }
      await registry.get('computer_open')!.execute({ windowId: '94321041156240' }, ctx)

      let callIdx = 0
      let runResult = ''
      const provider: Provider = {
        id: 'fake',
        stream: async function* (): AsyncIterable<StreamEvent> {
          callIdx += 1
          if (callIdx === 1) {
            yield { type: 'tool-call', id: 'tc-run', name: 'computer_run', args: { goal: 'Open Games', delivery_mode: 'foreground' } }
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          if (callIdx === 2) {
            yield { type: 'tool-call', id: 'tc-click', name: 'computer_act', args: { action: 'click', ref: 'c3', delivery_mode: 'foreground' } }
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          if (callIdx === 3) {
            yield { type: 'text', delta: 'STATUS: COMPLETED\nChecked result.' }
            yield { type: 'done', finishReason: 'stop' }
            return
          }
          yield { type: 'text', delta: 'Done.' }
          yield { type: 'done', finishReason: 'stop' }
        },
      }
      for await (const ev of runAgent({
        provider,
        model: 'fake',
        system: 'Outer',
        tools: registry.specs(),
        registry,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Open Games' }] }],
        permission: { policy: new DefaultPermissionPolicy({ mode: 'yolo' }), ask: async () => ({ allowed: true }) },
        context: ctx,
      })) {
        if (ev.type === 'tool-end' && ev.name === 'computer_run') runResult = ev.result
      }
      return runResult
    }

    const cleanRes = await runCase(clickClean)
    expect(cleanRes).toContain('[completed]')

    const busyRes = await runCase(clickBusy)
    expect(busyRes).toContain('[stopped_early (action refused or uncertain delivery)]')

    // Accessibility action with an explicit error stays stopped_early.
    const clickCleanError = vi.fn(async () => ({
      effect: 'unverifiable' as const,
      completion: 'unknown' as const,
      route: 'accessibility',
      summary: 'Click failed.',
      uncertain: true,
      error: 'atspi_timeout',
    }))
    expect(await runCase(clickCleanError)).toContain('[stopped_early (action refused or uncertain delivery)]')
  })

  it('does not mark computer_run stopped_early on clean unverifiable global_input clicks with a refreshed capture', async () => {
    const runGlobalInputCase = async (options: { error?: string; failRefresh?: boolean } = {}) => {
      const baseAdapter = makeFakeAdapter({
        clickElement: async () => ({
          effect: 'unverifiable' as const,
          completion: 'unknown' as const,
          route: 'global_input',
          summary: 'Clicked element [7].',
          uncertain: true,
          ...(options.error ? { error: options.error } : {}),
        }),
      })
      let snapCount = 0
      const adapter: ComputerDriverAdapter = options.failRefresh
        ? {
            ...baseAdapter,
            getWindowState: async (window, opts, signal) => {
              snapCount += 1
              if (snapCount >= 2) throw new Error('refresh failed')
              return baseAdapter.getWindowState(window, opts, signal)
            },
          }
        : baseAdapter
      const manager = new ComputerManager(adapter)
      const registry = createToolRegistry({ computer: manager })
      const ctx = {
        cwd: process.cwd(),
        turnId: `turn-global-input-${Math.random().toString(36).slice(2)}`,
        computer: manager,
        computerAllowed: true,
        visionConfirmed: false,
        signal: new AbortController().signal,
      }
      await registry.get('computer_open')!.execute({ windowId: '94321041156240' }, ctx)

      let callIdx = 0
      let outcome: { content: string; isError: boolean } | undefined
      const provider: Provider = {
        id: 'fake',
        stream: async function* (): AsyncIterable<StreamEvent> {
          callIdx += 1
          if (callIdx === 1) {
            yield { type: 'tool-call', id: 'tc-run', name: 'computer_run', args: { goal: 'Open Account', delivery_mode: 'foreground' } }
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          if (callIdx === 2) {
            yield { type: 'tool-call', id: 'tc-click', name: 'computer_act', args: { action: 'click', ref: 'c3', delivery_mode: 'foreground' } }
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          if (callIdx === 3) {
            yield { type: 'text', delta: 'STATUS: COMPLETED\nAccount page opened.' }
            yield { type: 'done', finishReason: 'stop' }
            return
          }
          yield { type: 'text', delta: 'Done.' }
          yield { type: 'done', finishReason: 'stop' }
        },
      }
      for await (const ev of runAgent({
        provider,
        model: 'fake',
        system: 'Outer',
        tools: registry.specs(),
        registry,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Open Account' }] }],
        permission: { policy: new DefaultPermissionPolicy({ mode: 'yolo' }), ask: async () => ({ allowed: true }) },
        context: ctx,
      })) {
        if (ev.type === 'tool-end' && ev.name === 'computer_run') {
          outcome = { content: ev.result, isError: ev.isError }
        }
      }
      return outcome!
    }

    const clean = await runGlobalInputCase()
    expect(clean.content).toContain('[completed]')
    expect(clean.isError).toBe(false)

    const withError = await runGlobalInputCase({ error: 'global_input_failed' })
    expect(withError.content).toContain('[stopped_early (action refused or uncertain delivery)]')
    expect(withError.isError).toBe(true)

    const withoutCapture = await runGlobalInputCase({ failRefresh: true })
    expect(withoutCapture.content).toContain('[stopped_early (action refused or uncertain delivery)]')
    expect(withoutCapture.isError).toBe(true)
  })

  it('keeps stopped_early for interrupted batches and missing snapshots on unverifiable accessibility clicks', async () => {
    const runBatch = async (snapshotNull: boolean) => {
      const baseAdapter = makeFakeAdapter({
        clickElement: async () => ({
          effect: 'unverifiable' as const,
          completion: 'unknown' as const,
          route: 'accessibility',
          summary: 'Clicked element [7].',
          uncertain: true,
        }),
      })
      let snapCount = 0
      const adapter: ComputerDriverAdapter = snapshotNull
        ? {
            ...baseAdapter,
            getWindowState: async (window, options, signal) => {
              snapCount += 1
              if (snapCount >= 2) throw new Error('refresh failed')
              return baseAdapter.getWindowState(window, options, signal)
            },
          }
        : baseAdapter
      const mgr = new ComputerManager(adapter)
      const reg = createToolRegistry({ computer: mgr })
      const runCtx = {
        cwd: process.cwd(),
        turnId: `turn-unverifiable-edge-${Math.random().toString(36).slice(2)}`,
        computer: mgr,
        computerAllowed: true,
        visionConfirmed: false,
        signal: new AbortController().signal,
      }
      await reg.get('computer_open')!.execute({ windowId: '94321041156240' }, runCtx)

      let callIdx = 0
      let runResult = ''
      const provider: Provider = {
        id: 'fake',
        stream: async function* (): AsyncIterable<StreamEvent> {
          callIdx += 1
          if (callIdx === 1) {
            yield { type: 'tool-call', id: 'tc-run', name: 'computer_run', args: { goal: 'Do action', delivery_mode: 'foreground' } }
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          if (callIdx === 2) {
            yield {
              type: 'tool-call',
              id: 'tc-act',
              name: 'computer_act',
              args: snapshotNull
                ? { action: 'click', ref: 'c3', delivery_mode: 'foreground' }
                : { steps: [{ action: 'click', ref: 'c3' }, { action: 'press', key: 'Return' }], delivery_mode: 'foreground' },
            }
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          if (callIdx === 3) {
            yield { type: 'text', delta: 'Stopped.' }
            yield { type: 'done', finishReason: 'stop' }
            return
          }
          yield { type: 'text', delta: 'Done.' }
          yield { type: 'done', finishReason: 'stop' }
        },
      }
      for await (const ev of runAgent({
        provider,
        model: 'fake',
        system: 'Outer',
        tools: reg.specs(),
        registry: reg,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Do action' }] }],
        permission: { policy: new DefaultPermissionPolicy({ mode: 'yolo' }), ask: async () => ({ allowed: true }) },
        context: runCtx,
      })) {
        if (ev.type === 'tool-end' && ev.name === 'computer_run') runResult = ev.result
      }
      return runResult
    }

    expect(await runBatch(false)).toContain('[stopped_early (action refused or uncertain delivery)]')
    expect(await runBatch(true)).toContain('[stopped_early (action refused or uncertain delivery)]')
  })

  it('allows same-window title updates when requireTitleMatch is false while still rejecting snapshot drift', async () => {
    let title = 'Milo — Mozilla Firefox'
    const baseAdapter = makeFakeAdapter({
      listWindows: async () => [
        {
          windowId: '94321041156240',
          pid: 12866,
          appName: 'firefox',
          title,
          bounds: { x: 0, y: 0, width: 800, height: 600 },
          isOnScreen: true,
        },
      ],
      getWindowState: async (win) => ({
        snapshotId: 'snap-1',
        pid: win.pid,
        windowId: win.windowId,
        appName: win.appName,
        windowTitle: title,
        elements: [{ elementIndex: 0n, role: 'push button', depth: 0, elementToken: 'tok-1', label: 'New tab', actions: ['Press'] }],
        degraded: false,
        truncated: false,
      }),
      clickElement: async () => ({
        effect: 'confirmed',
        completion: 'completed',
        route: 'accessibility',
        summary: 'Clicked New tab.',
        uncertain: false,
      }),
    })
    const manager = new ComputerManager(baseAdapter)
    const turnId = 'turn-title-opt'
    await createToolRegistry({ computer: manager }).get('computer_open')!.execute({ windowId: '94321041156240' }, {
      cwd: process.cwd(),
      turnId,
      computer: manager,
      computerAllowed: true,
      visionConfirmed: false,
      signal: new AbortController().signal,
    })

    const planned = await manager.planAction(turnId, { action: 'click', ref: 'c1' })
    expect(planned.ok).toBe(true)
    if (!planned.ok) return

    // Simulate Firefox updating its title between planAction and act with requireTitleMatch: false.
    title = 'Mozilla Firefox'
    manager.stagePendingAction(turnId, planned, { requireTitleMatch: false })
    const actRes = await manager.act({ turnId, input: { action: 'click', ref: 'c1' }, visionConfirmed: false })
    expect(actRes.ok).toBe(true)

    // Snapshot/captureId drift is still rejected even when requireTitleMatch is false.
    const nextPlan = await manager.planAction(turnId, { action: 'click', ref: 'c2' })
    expect(nextPlan.ok).toBe(true)
    if (!nextPlan.ok) return
    manager.stagePendingAction(turnId, { ...nextPlan, captureId: 'stale-capture' }, { requireTitleMatch: false })
    const driftRes = await manager.act({ turnId, input: { action: 'click', ref: 'c2' }, visionConfirmed: false })
    expect(driftRes.ok).toBe(false)
    if (!driftRes.ok) {
      expect(driftRes.error).toContain('Snapshot changed while approval was pending')
    }
  })

  it('binds a window directly inside computer_run with a single upfront approval and validates selectors before prompting', async () => {
    const clickElement = vi.fn(async () => ({
      effect: 'confirmed' as const,
      completion: 'completed' as const,
      route: 'accessibility',
      summary: 'Clicked.',
      uncertain: false,
    }))
    const adapter = makeFakeAdapter({ clickElement })
    const manager = new ComputerManager(adapter)
    const registry = createToolRegistry({ computer: manager })
    const ask = vi.fn(async () => ({ allowed: true }))
    let callIdx = 0
    let runResult = ''
    const provider: Provider = {
      id: 'fake',
      stream: async function* (): AsyncIterable<StreamEvent> {
        callIdx += 1
        if (callIdx === 1) {
          yield {
            type: 'tool-call',
            id: 'tc-run-invalid-launch',
            name: 'computer_run',
            args: { launch: true, goal: 'Should fail before approval' },
          }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (callIdx === 2) {
          yield {
            type: 'tool-call',
            id: 'tc-run-invalid-steps',
            name: 'computer_run',
            args: { windowId: '94321041156240', goal: 'Bad steps', max_steps: 99 },
          }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (callIdx === 3) {
          yield {
            type: 'tool-call',
            id: 'tc-run-direct',
            name: 'computer_run',
            args: { windowId: '94321041156240', goal: 'Click one button', max_steps: 3 },
          }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (callIdx === 4) {
          yield { type: 'tool-call', id: 'tc-click', name: 'computer_act', args: { action: 'click', ref: 'c3' } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (callIdx === 5) {
          yield { type: 'text', delta: 'STATUS: COMPLETED\nClicked directly.' }
          yield { type: 'done', finishReason: 'stop' }
          return
        }
        yield { type: 'text', delta: 'Finished.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    for await (const ev of runAgent({
      provider,
      model: 'fake',
      system: 'Outer',
      tools: registry.specs(),
      registry,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Click one button' }] }],
      permission: { policy: new DefaultPermissionPolicy({ mode: 'ask' }), ask },
      context: {
        cwd: process.cwd(),
        turnId: 'turn-run-direct-bind',
        computer: manager,
        computerAllowed: true,
        visionConfirmed: false,
        signal: new AbortController().signal,
      },
    })) {
      if (ev.type === 'tool-end' && ev.name === 'computer_run') runResult = ev.result
    }
    expect(ask).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(ask.mock.calls[0])).toContain('94321041156240')
    expect(clickElement).toHaveBeenCalledTimes(1)
    expect(runResult).toContain('[completed]')

    // Denied approval clears any staged open target and binds no window.
    const denyManager = new ComputerManager(adapter)
    const denyRegistry = createToolRegistry({ computer: denyManager })
    const denyAsk = vi.fn(async () => ({ allowed: false }))
    let denyCall = 0
    const denyProvider: Provider = {
      id: 'fake',
      stream: async function* (): AsyncIterable<StreamEvent> {
        denyCall += 1
        if (denyCall === 1) {
          yield {
            type: 'tool-call',
            id: 'tc-run-deny',
            name: 'computer_run',
            args: { windowId: '94321041156240', goal: 'Denied click' },
          }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'text', delta: 'Denied.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    for await (const _ev of runAgent({
      provider: denyProvider,
      model: 'fake',
      system: 'Outer',
      tools: denyRegistry.specs(),
      registry: denyRegistry,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Denied click' }] }],
      permission: { policy: new DefaultPermissionPolicy({ mode: 'ask' }), ask: denyAsk },
      context: {
        cwd: process.cwd(),
        turnId: 'turn-run-deny',
        computer: denyManager,
        computerAllowed: true,
        visionConfirmed: false,
        signal: new AbortController().signal,
      },
    })) {
      // drain
    }
    expect(denyAsk).toHaveBeenCalledTimes(1)
    expect(denyManager.boundWindow('turn-run-deny')).toBeNull()
    expect(denyManager.takePendingOpen('turn-run-deny')).toBeUndefined()
  })

  it('redacts values of sensitive desktop fields in formatted observations', async () => {
    const adapter = makeFakeAdapter({
      getWindowState: async (win) => ({
        snapshotId: 'snap-sensitive',
        pid: win.pid,
        windowId: win.windowId,
        appName: win.appName,
        windowTitle: win.title,
        degraded: false,
        truncated: false,
        elements: [
          { elementIndex: 0n, role: 'password text', depth: 0, label: 'Password', value: 'fict-pass-9999', isPassword: true },
          { elementIndex: 1n, role: 'text', depth: 0, label: 'One-time code', value: '000123' },
          { elementIndex: 2n, role: 'text', depth: 0, label: 'Search', value: 'hello world' },
        ],
      }),
    })
    const manager = new ComputerManager(adapter)
    const registry = createToolRegistry({ computer: manager })
    const openTool = registry.get('computer_open')!
    const res = await openTool.execute(
      { windowId: '94321041156240' },
      {
        cwd: process.cwd(),
        turnId: 'turn-sens',
        computerAllowed: true,
        visionConfirmed: false,
        signal: new AbortController().signal,
      },
    )
    expect(res.isError).toBeFalsy()
    expect(res.content).not.toContain('fict-pass-9999')
    expect(res.content).not.toContain('000123')
    expect(res.content).toContain('[filled]')
    expect(res.content).toContain('value="hello world"')
  })

  it('avoids contradictory refused+completed outcomes and preserves DriverError.Tool errorCode', () => {
    const interruptedCompleted = driverErrorInfo({
      tag: 'ActionInterrupted',
      inner: { completion: 1, reason: 'timed out after dispatch' },
    })
    expect(interruptedCompleted.effect).toBe('unverifiable')
    expect(interruptedCompleted.completion).toBe('completed')
    expect(interruptedCompleted.uncertain).toBe(true)

    const interruptedNotStarted = driverErrorInfo({
      tag: 'ActionInterrupted',
      inner: { completion: 0, reason: 'cancelled before dispatch' },
    })
    expect(interruptedNotStarted.effect).toBe('refused')
    expect(interruptedNotStarted.completion).toBe('not_started')
    expect(interruptedNotStarted.uncertain).toBe(false)

    const preDispatchTool = driverErrorInfo({
      tag: 'Tool',
      inner: { tool: 'click', errorCode: 'client_xwayland', message: 'XWayland window refused' },
    })
    expect(preDispatchTool.code).toBe('client_xwayland')
    expect(preDispatchTool.effect).toBe('refused')
    expect(preDispatchTool.completion).toBe('not_started')
    expect(preDispatchTool.uncertain).toBe(false)
  })

  it('normalizes typed and JSON driver results identically when the JSON uses outer fallback fields', () => {
    const typed = toOutcome({
      effect: 4, route: 1, summary: 'Window busy.', error: { code: 'input_busy', hint: 'Wait.' },
      delivery: { mode: 1, deliveredCount: 0 },
    })
    const json = toolResultToOutcome({
      text: ' Window busy. ', errorCode: 'input_busy', images: [], isError: true, degraded: false, rawJson: '{}',
      structuredJson: JSON.stringify({
        effect: 'refused', route: 'synthetic_events', summary: ' ', error: { code: '', hint: 'Wait.' },
        delivery: { mode: 'foreground', delivered_count: 0 },
      }),
    })
    expect(json).toEqual(typed)
    expect(json).toMatchObject({ error: 'Window busy.', errorCode: 'input_busy', hint: 'Wait.', deliveredCount: 0 })
  })

  it('preserves deliveredCount, evidence, escalation, and popupWindowId from SDK results', () => {
    const typed = toOutcome({
      effect: 0,
      route: 0,
      delivery: { mode: 0, deliveredCount: 1 },
      evidence: [{ kind: 0, detail: 'Expression=42' }],
      escalation: { target: 1, reason: 0 },
      summary: 'Clicked button (popup: window_id=88123)',
    })
    expect(typed.deliveryMode).toBe('background')
    expect(typed.deliveredCount).toBe(1)
    expect(typed.evidence).toEqual([{ kind: 'value_readback', detail: 'Expression=42' }])
    expect(typed.escalation).toEqual({ target: 'foreground', reason: 'route_unavailable' })
    expect(typed.popupWindowId).toBe('88123')

    const parsed = toolResultToOutcome({
      text: 'ok',
      images: [],
      isError: false,
      degraded: false,
      rawJson: '{}',
      structuredJson: JSON.stringify({
        effect: 'unverifiable',
        route: 'synthetic_events',
        delivery: { mode: 'background', delivered_count: 0 },
        evidence: [{ kind: 'window_change', detail: 'popup opened' }],
        escalation: { target: 'foreground', reason: 'effect_unconfirmed' },
        popup: { window_id: 99456 },
        summary: 'Dispatched click.',
      }),
    })
    expect(parsed.deliveredCount).toBe(0)
    expect(parsed.deliveryMode).toBe('background')
    expect(parsed.evidence).toEqual([{ kind: 'window_change', detail: 'popup opened' }])
    expect(parsed.escalation).toEqual({ target: 'foreground', reason: 'effect_unconfirmed' })
    expect(parsed.popupWindowId).toBe('99456')
  })

  it('prefers screenshotFrame, maps HiDPI desktop frames using windowBounds, and rejects invalid captures', () => {
    const shot = {
      mimeType: 'image/png' as const,
      data: FAKE_PNG_B64,
      width: 800,
      height: 1000,
      scale: 2,
      frameValid: true,
      windowBounds: { x: 100, y: 100, width: 400, height: 500 },
    }
    const fromScreenshotFrame = resolveElementClickPoint(
      { ref: 'c1', screenshotFrame: { x: 20, y: 40, width: 80, height: 20 }, frame: { x: 999, y: 999, width: 10, height: 10 } },
      shot,
    )
    expect(fromScreenshotFrame).toEqual({ ok: true, x: 60, y: 50 })

    const fromDesktopFrame = resolveElementClickPoint(
      { ref: 'c2', frame: { x: 150, y: 200, width: 40, height: 20 } },
      shot,
    )
    expect(fromDesktopFrame).toEqual({ ok: true, x: 140, y: 220 })

    const missingBounds = resolveElementClickPoint(
      { ref: 'c3', frame: { x: 150, y: 200, width: 40, height: 20 } },
      { ...shot, windowBounds: undefined },
    )
    expect(missingBounds.ok).toBe(false)

    const invalidFrame = resolveElementClickPoint(
      { ref: 'c4', screenshotFrame: { x: 20, y: 40, width: 80, height: 20 } },
      { ...shot, frameValid: false },
    )
    expect(invalidFrame.ok).toBe(false)
  })

  it('classifies toolkit and compositor refusal codes consistently', () => {
    expect(classifyComputerFailure({ errorCode: 'client_xwayland', summary: '' })?.category).toBe('client_xwayland')
    expect(classifyComputerFailure({ errorCode: 'client_not_bound', summary: '' })?.category).toBe('client_not_bound')
    expect(classifyComputerFailure({ errorCode: 'client_drops_background_keys', summary: '' })?.category).toBe('client_drops_background_keys')
    expect(classifyComputerFailure({ errorCode: 'primary_target_busy', summary: '' })?.category).toBe('target_busy')
    expect(classifyComputerFailure({ errorCode: 'stale_target', summary: '' })?.category).toBe('stale_target')
    expect(classifyComputerFailure({ errorCode: 'atspi_bridge_disabled', summary: '' })?.category).toBe('atspi_bridge_disabled')
    expect(classifyComputerFailure({ errorCode: 'foreground_keyboard_caps_lock', summary: '' })?.category).toBe('caps_lock')
  })

  it('allows inspecting reported popup windows of the same pid and blocks unrelated windowIds', async () => {
    const adapter = makeFakeAdapter({
      getWindowState: async (win) => ({
        snapshotId: `snap-${win.windowId}`,
        pid: win.pid,
        windowId: win.windowId,
        appName: win.appName,
        windowTitle: win.title,
        degraded: false,
        truncated: false,
        popups: win.windowId === '94321041156240' ? [{ windowId: '94321041159999', title: 'Context Menu' }] : undefined,
        elements: [
          { elementIndex: 0n, role: 'menu item', depth: 1, elementToken: 'tok-item', label: 'Copy', enabled: true, actions: ['click'] },
        ],
      }),
    })
    const manager = new ComputerManager(adapter)
    await manager.openWindow({ turnId: 't-popup', expectedWindow: sampleWindow(), visionConfirmed: false })

    const okPopup = await manager.snapshot({ turnId: 't-popup', windowId: '94321041159999', visionConfirmed: false })
    expect(okPopup.ok).toBe(true)

    const blockedPopup = await manager.snapshot({ turnId: 't-popup', windowId: '777777777', visionConfirmed: false })
    expect(blockedPopup.ok).toBe(false)
  })

  it('reconciles child windows only after a complete main window observation', async () => {
    const main = sampleWindow()
    const popupId = '94321041159999'
    let reportPopup = true
    let truncated = false
    const adapter = makeFakeAdapter({
      getWindowState: async (win): Promise<RawWindowState> => ({
        snapshotId: 'snap', pid: win.pid, windowId: win.windowId, appName: win.appName,
        windowTitle: win.title, degraded: false, truncated,
        popups: win.windowId === main.windowId && reportPopup ? [{ windowId: popupId }] : undefined,
        elements: [{ elementIndex: 0n, role: 'button', depth: 1, elementToken: 'tok', label: 'Menu', enabled: true, actions: ['click'] }],
      }),
    })
    const manager = new ComputerManager(adapter)
    await manager.openWindow({ turnId: 'reconcile-popup', expectedWindow: main, visionConfirmed: false })
    reportPopup = false
    await manager.snapshot({ turnId: 'reconcile-popup', query: 'Menu', visionConfirmed: false })
    expect((await manager.snapshot({ turnId: 'reconcile-popup', windowId: popupId, visionConfirmed: false })).ok).toBe(true)
    truncated = true
    await manager.snapshot({ turnId: 'reconcile-popup', visionConfirmed: false })
    expect((await manager.snapshot({ turnId: 'reconcile-popup', windowId: popupId, visionConfirmed: false })).ok).toBe(true)
    truncated = false
    await manager.snapshot({ turnId: 'reconcile-popup', visionConfirmed: false })
    expect((await manager.snapshot({ turnId: 'reconcile-popup', windowId: popupId, visionConfirmed: false })).ok).toBe(false)
  })

  it('keeps a popup authorized when its post-action refresh times out', async () => {
    const main = sampleWindow()
    const popupId = '94321041159999'
    let refreshFailure: string | undefined
    const adapter = makeFakeAdapter({
      getWindowState: async (win): Promise<RawWindowState> => {
        if (win.windowId === popupId && refreshFailure) throw new Error(refreshFailure)
        return {
          snapshotId: 'snap', pid: win.pid, windowId: win.windowId, appName: win.appName,
          windowTitle: win.title, degraded: false, truncated: false,
          popups: win.windowId === main.windowId ? [{ windowId: popupId }] : undefined,
          elements: [{ elementIndex: 0n, role: 'button', depth: 1, elementToken: 'tok', label: 'Item', enabled: true, actions: ['click'] }],
        }
      },
      clickElement: async (): Promise<ComputerActionOutcome> => {
        refreshFailure = 'window state timed out'
        return { effect: 'confirmed', completion: 'completed', route: 'accessibility', summary: 'Clicked.', uncertain: false }
      },
    })
    const manager = new ComputerManager(adapter)
    await manager.openWindow({ turnId: 'popup-timeout', expectedWindow: main, visionConfirmed: false })
    const popup = await manager.snapshot({ turnId: 'popup-timeout', windowId: popupId, visionConfirmed: false })
    expect(popup.ok).toBe(true)
    if (!popup.ok) return
    const acted = await manager.act({ turnId: 'popup-timeout', input: { action: 'click', ref: popup.observation.snapshot.elementList[0]?.ref, windowId: popupId }, visionConfirmed: false })
    expect(acted.ok).toBe(true)
    if (acted.ok) expect(acted.result.refreshError).toContain('timed out')
    refreshFailure = undefined
    const again = await manager.snapshot({ turnId: 'popup-timeout', windowId: popupId, visionConfirmed: false })
    expect(again.ok).toBe(true)
    if (!again.ok) return
    // A transport error mentioning a window is not evidence that the window closed.
    refreshFailure = 'window transport closed'
    const transportAdapter = adapter.clickElement
    adapter.clickElement = async (...args) => {
      const result = await transportAdapter(...args)
      refreshFailure = 'window transport closed'
      return result
    }
    const second = await manager.act({ turnId: 'popup-timeout', input: { action: 'click', ref: again.observation.snapshot.elementList[0]?.ref, windowId: popupId }, visionConfirmed: false })
    expect(second.ok).toBe(true)
    if (second.ok) expect(second.result.refreshError).toContain('transport closed')
    refreshFailure = undefined
    expect((await manager.snapshot({ turnId: 'popup-timeout', windowId: popupId, visionConfirmed: false })).ok).toBe(true)
  })

  it('recovers stale_token for scrolling once when strictly one non-sensitive element matches and refuses ambiguous matches', async () => {
    let scrolls = 0
    const uniqueAdapter = makeFakeAdapter({
      scroll: async () => {
        scrolls += 1
        if (scrolls === 1) {
          return {
            effect: 'refused',
            completion: 'not_started',
            route: 'accessibility',
            errorCode: 'stale_token',
            summary: 'stale token',
            uncertain: false,
          }
        }
        return {
          effect: 'confirmed',
          completion: 'completed',
          route: 'accessibility',
          summary: 'Scrolled Seven.',
          uncertain: false,
        }
      },
    })
    const uniqueManager = new ComputerManager(uniqueAdapter)
    await uniqueManager.openWindow({ turnId: 't-stale-ok', expectedWindow: sampleWindow(), visionConfirmed: false })
    const resOk = await uniqueManager.act({
      turnId: 't-stale-ok',
      input: { action: 'scroll', direction: 'down', ref: 'c1' },
      visionConfirmed: false,
    })
    expect(resOk.ok).toBe(true)
    if (resOk.ok) {
      expect(resOk.result.recoveredStaleRef).toBe(true)
      expect(resOk.result.outcome.effect).toBe('confirmed')
    }
    expect(scrolls).toBe(2)

    let ambigScrolls = 0
    const ambigAdapter = makeFakeAdapter({
      getWindowState: async (win) => ({
        snapshotId: 'snap-ambig',
        pid: win.pid,
        windowId: win.windowId,
        appName: win.appName,
        windowTitle: win.title,
        degraded: false,
        truncated: false,
        elements: [
          { elementIndex: 0n, role: 'button', depth: 1, elementToken: 'tok-a', label: 'Seven', enabled: true, actions: ['click'] },
          { elementIndex: 1n, role: 'button', depth: 1, elementToken: 'tok-b', label: 'Seven', enabled: true, actions: ['click'] },
        ],
      }),
      scroll: async () => {
        ambigScrolls += 1
        return {
          effect: 'refused',
          completion: 'not_started',
          route: 'accessibility',
          errorCode: 'stale_token',
          summary: 'stale token',
          uncertain: false,
        }
      },
    })
    const ambigManager = new ComputerManager(ambigAdapter)
    await ambigManager.openWindow({ turnId: 't-stale-ambig', expectedWindow: sampleWindow(), visionConfirmed: false })
    const resAmbig = await ambigManager.act({
      turnId: 't-stale-ambig',
      input: { action: 'scroll', direction: 'down', ref: 'c1' },
      visionConfirmed: false,
    })
    expect(resAmbig.ok).toBe(true)
    if (resAmbig.ok) {
      expect(resAmbig.result.recoveredStaleRef).toBeUndefined()
      expect(resAmbig.result.outcome.effect).toBe('refused')
    }
    expect(ambigScrolls).toBe(1)
  })

  it.each(['Transfer', 'Yes', 'Save'])('refreshes without redispatching a stale click on %s', async (label) => {
    let captures = 0
    const clickElement = vi.fn(async (): Promise<ComputerActionOutcome> => ({
      effect: 'refused', completion: 'not_started', route: 'accessibility',
      errorCode: 'stale_token', summary: 'stale token', uncertain: false,
    }))
    const adapter = makeFakeAdapter({
      getWindowState: async (win): Promise<RawWindowState> => {
        const snapshotId = `snap-${++captures}`
        return {
          snapshotId, pid: win.pid, windowId: win.windowId, appName: win.appName,
          windowTitle: win.title, degraded: false, truncated: false, elementsComplete: true,
          elements: [{ elementIndex: 0n, role: 'button', depth: 1, elementToken: `${snapshotId}:0`, label, enabled: true, actions: ['click'] }],
        }
      },
      clickElement,
    })
    const manager = new ComputerManager(adapter)
    await manager.openWindow({ turnId: 'stale-click', expectedWindow: sampleWindow(), visionConfirmed: false })
    const result = await manager.act({ turnId: 'stale-click', input: { action: 'click', ref: 'c1' }, visionConfirmed: false })
    expect(result.ok && result.result.outcome.effect).toBe('refused')
    expect(result.ok && result.result.recoveredStaleRef).toBeUndefined()
    expect(result.ok && result.result.snapshot?.elementList[0]).toMatchObject({ label, elementToken: 'snap-2:0' })
    expect(clickElement).toHaveBeenCalledTimes(1)
  })

  it.each([
    { truncated: true, elementsComplete: true },
    { truncated: false, elementsComplete: false },
  ])('refuses to recover stale scrolling from an incomplete observation ($truncated, $elementsComplete)', async ({ truncated, elementsComplete }) => {
    let scrolls = 0
    const adapter = makeFakeAdapter({
      getWindowState: async (win): Promise<RawWindowState> => ({
        snapshotId: 'snap', pid: win.pid, windowId: win.windowId, appName: win.appName,
        windowTitle: win.title, degraded: false, truncated: scrolls > 0 && truncated,
        elementsComplete: scrolls === 0 || elementsComplete,
        elements: [{ elementIndex: 0n, role: 'list', depth: 1, elementToken: 'token', label: 'Items', enabled: true }],
      }),
      scroll: async () => {
        scrolls++
        return { effect: 'refused', completion: 'not_started', route: 'accessibility', errorCode: 'stale_token', summary: 'stale token', uncertain: false }
      },
    })
    const manager = new ComputerManager(adapter)
    await manager.openWindow({ turnId: 'stale-incomplete', expectedWindow: sampleWindow(), visionConfirmed: false })
    const result = await manager.act({ turnId: 'stale-incomplete', input: { action: 'scroll', direction: 'down', ref: 'c1' }, visionConfirmed: false })
    expect(result.ok && result.result.outcome.effect).toBe('refused')
    expect(scrolls).toBe(1)
  })

  it.each([
    { error: new Error('connection lost'), effect: 'unverifiable', completion: 'unknown', uncertain: true },
    { error: { tag: 'ActionInterrupted', inner: { completion: 'not_started', message: 'not dispatched' } }, effect: 'refused', completion: 'not_started', uncertain: false },
  ])('reports the outcome of a thrown stale ref redispatch', async ({ error, effect, completion, uncertain }) => {
    let scrolls = 0
    const adapter = makeFakeAdapter({
      scroll: async () => {
        scrolls++
        if (scrolls > 1) throw error
        return { effect: 'refused', completion: 'not_started', route: 'accessibility', errorCode: 'stale_token', summary: 'stale token', uncertain: false }
      },
    })
    const manager = new ComputerManager(adapter)
    await manager.openWindow({ turnId: 'stale-throw', expectedWindow: sampleWindow(), visionConfirmed: false })
    const result = await manager.act({ turnId: 'stale-throw', input: { action: 'scroll', direction: 'down', ref: 'c1' }, visionConfirmed: false })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.result.outcome).toMatchObject({ effect, completion, uncertain })
      expect(result.result.recoveredStaleRef).toBeUndefined()
    }
    expect(scrolls).toBe(2)
  })

  it('supports menu invocation, scroll by ref, verifyState postcondition, and query redaction', async () => {
    const invokeMenu = vi.fn(async (): Promise<ComputerActionOutcome> => ({
      effect: 'confirmed',
      completion: 'completed',
      route: 'accessibility',
      summary: 'Invoked File > Save.',
      uncertain: false,
      evidence: [{ kind: 'value_readback', detail: 'private evidence' }],
    }))
    const scroll = vi.fn(async (): Promise<ComputerActionOutcome> => ({
      effect: 'confirmed',
      completion: 'completed',
      route: 'accessibility',
      summary: 'Scrolled.',
      uncertain: false,
    }))
    const verifyState = vi.fn(async () => ({
      status: 'satisfied' as const,
      stable: true,
      elapsedMs: 15,
      samples: 2,
      details: ['private verification detail'],
    }))
    const adapter = makeFakeAdapter({ scroll })
    adapter.invokeMenu = invokeMenu
    adapter.verifyState = verifyState

    const manager = new ComputerManager(adapter)
    const registry = createToolRegistry({ computer: manager })
    const ctx = {
      cwd: process.cwd(),
      turnId: 't-menu-verify',
      computerAllowed: true,
      visionConfirmed: false,
      signal: new AbortController().signal,
    }
    await manager.openWindow({ turnId: ctx.turnId, expectedWindow: sampleWindow(), visionConfirmed: false })
    const actTool = registry.get('computer_act')!

    const menuRes = await actTool.execute(
      {
        action: 'menu',
        menu_path: ['File', 'Save'],
        verify: { role: 'button', label_contains: 'Seven', exists: true },
      },
      ctx,
    )
    expect(menuRes.isError).toBe(false)
    expect(invokeMenu).toHaveBeenCalledWith(expect.anything(), ['File', 'Save'], { deliveryMode: 'background' }, expect.anything())
    expect(verifyState).toHaveBeenCalledTimes(1)
    expect(menuRes.content).toContain('Verification: satisfied (stable)')
    expect(menuRes.content).toContain('private verification detail')
    expect(menuRes.content).toContain('private evidence')
    expect(menuRes.persistedContent).not.toContain('private verification detail')
    expect(menuRes.persistedContent).not.toContain('private evidence')

    const scrollRes = await actTool.execute({ action: 'scroll', ref: 'c4', direction: 'down', amount: 4 }, ctx)
    expect(scrollRes.isError).toBe(false)
    expect(scroll).toHaveBeenCalledWith(
      expect.anything(),
      0,
      0,
      'down',
      4,
      expect.anything(),
      expect.objectContaining({ elementToken: 'tok-btn-2' }),
    )

    expect(sanitizeToolArgsForPersistence('computer_snapshot', { query: 'private search', since: true })).toEqual({
      query: '[redacted]',
      since: true,
    })
  })

  it('redacts passwords and sensitive fields from parsed elements and observations', () => {
    const fields = [
      { role: 'text box', label: 'Account', is_password: true, isPassword: false, value: 'snake-secret' },
      { role: 'text box', label: 'Key', isPassword: true, is_password: false, value: 'camel-secret' },
      { role: 'password text', label: 'Access', value: 'role-secret' },
      { role: 'text box', label: 'Card number', value: 'label-secret' },
      { role: 'text box', label: 'Note', isPassword: false, value: 'ordinary value' },
    ]
    const parsed = parseWindowStatePayload({ elements: fields, observations: fields }, [], sampleWindow(), false)
    expect(parsed.elements.map((element) => element.value)).toEqual([
      undefined, undefined, undefined, undefined, 'ordinary value',
    ])
    expect(parsed.elements.slice(0, 2).map((element) => element.isPassword)).toEqual([true, true])
    expect(parsed.observationsText).toBe([
      'text box "Account" [filled]',
      'text box "Key" [filled]',
      'password text "Access" [filled]',
      'text box "Card number" [filled]',
      'text box "Note" =ordinary value',
    ].join('\n'))
  })

  it('requires explicit screenshot_frame_valid=true and preserves BigInt windowId, geometry, and popups in parseWindowStatePayload', () => {
    const win = sampleWindow({ windowId: '18446744073709551615' })

    // Missing screenshot_frame_valid must never be assumed valid.
    const missingFlag = parseWindowStatePayload(
      {
        snapshot_id: 's1',
        screenshot_width: 800,
        screenshot_height: 600,
        elements: [],
      },
      [{ mimeType: 'image/png', dataBase64: FAKE_PNG_B64 }],
      win,
      true,
    )
    expect(missingFlag.screenshot?.frameValid).toBe(false)

    // Explicit screenshot_frame_valid=true preserves scale, windowBounds, screenshotFrame, popups, and 64-bit windowId.
    const valid = parseWindowStatePayload(
      {
        snapshot_id: 's2',
        window_id: 18446744073709551615n,
        screenshot_width: 800,
        screenshot_height: 1000,
        frame_scale: 2,
        screenshot_frame_valid: true,
        window_bounds: { x: 100, y: 120, width: 400, height: 500 },
        total_element_count: 10,
        returned_element_count: 1,
        elements_complete: false,
        popups: [{ window_id: 998877n, title: 'Dropdown', bounds: { x: 110, y: 150, width: 200, height: 180 } }],
        elements: [
          {
            element_index: 0n,
            role: 'button',
            depth: 1,
            element_token: 's2:0',
            label: 'Confirm',
            screenshot_frame: { x: 20, y: 30, w: 80, h: 24 },
          },
        ],
      },
      [{ mimeType: 'image/png', dataBase64: FAKE_PNG_B64 }],
      win,
      true,
    )
    expect(valid.windowId).toBe('18446744073709551615')
    expect(valid.screenshot?.frameValid).toBe(true)
    expect(valid.screenshot?.scale).toBe(2)
    expect(valid.screenshot?.windowBounds).toEqual({ x: 100, y: 120, width: 400, height: 500 })
    expect(valid.totalElementCount).toBe(10)
    expect(valid.returnedElementCount).toBe(1)
    expect(valid.elementsComplete).toBe(false)
    expect(valid.popups).toEqual([
      { windowId: '998877', title: 'Dropdown', bounds: { x: 110, y: 150, width: 200, height: 180 } },
    ])
    expect(valid.elements[0]?.screenshotFrame).toEqual({ x: 20, y: 30, width: 80, height: 24 })
  })

  it('rebinds existing elements on since=true no_change and falls back to a full read on empty diff payloads', async () => {
    let calls = 0
    let mode: 'no_change' | 'empty_diff' = 'no_change'
    const stateSpy = vi.fn(async (win: DiscoveredWindow, opts?: { since?: string }): Promise<RawWindowState> => {
      calls += 1
      const snapId = `snap${calls}`
      if (opts?.since) {
        return {
          snapshotId: snapId,
          pid: win.pid,
          windowId: win.windowId,
          appName: win.appName,
          windowTitle: win.title,
          elements: [],
          totalElementCount: 2,
          returnedElementCount: 0,
          elementsComplete: true,
          degraded: false,
          truncated: false,
          sinceStatus: mode === 'no_change' ? 'no_change' : 'diff',
          treeDiff: mode === 'no_change' ? `no change since ${opts.since}` : '~ [0] button',
        }
      }
      return {
        snapshotId: snapId,
        pid: win.pid,
        windowId: win.windowId,
        appName: win.appName,
        windowTitle: win.title,
        elements: [
          { elementIndex: 0n, role: 'button', depth: 1, elementToken: `${snapId}:0`, label: 'Save', enabled: true, actions: ['click'] },
          { elementIndex: 1n, role: 'text box', depth: 1, elementToken: `${snapId}:1`, label: 'Note', enabled: true, actions: ['set_value'] },
        ],
        totalElementCount: 2,
        returnedElementCount: 2,
        elementsComplete: true,
        degraded: false,
        truncated: false,
      }
    })

    const manager = new ComputerManager(makeFakeAdapter({ getWindowState: stateSpy }))
    const opened = await manager.openWindow({ turnId: 't-since-rebind', expectedWindow: sampleWindow(), visionConfirmed: false })
    expect(opened.ok).toBe(true)

    // 1. no_change with empty elements[] preserves refs, rebinds tokens to the new snapshotId, and stays non-degraded.
    const unchanged = await manager.snapshot({ turnId: 't-since-rebind', since: true, visionConfirmed: false })
    expect(unchanged.ok).toBe(true)
    if (unchanged.ok) {
      expect(unchanged.observation.snapshot.sinceStatus).toBe('no_change')
      expect(unchanged.observation.snapshot.degraded).toBe(false)
      expect(unchanged.observation.snapshot.elementList).toHaveLength(2)
      expect(unchanged.observation.snapshot.elementList[0]?.elementToken).toBe(
        `${unchanged.observation.snapshot.captureId}:0`,
      )
      expect(unchanged.observation.snapshot.elementList[1]?.elementToken).toBe(
        `${unchanged.observation.snapshot.captureId}:1`,
      )
    }

    // 2. diff with empty elements[] falls back to a full read so refs are never lost.
    mode = 'empty_diff'
    const callsBeforeDiff = stateSpy.mock.calls.length
    const diffed = await manager.snapshot({ turnId: 't-since-rebind', since: true, visionConfirmed: false })
    expect(diffed.ok).toBe(true)
    expect(stateSpy.mock.calls.length).toBe(callsBeforeDiff + 2)
    if (diffed.ok) {
      expect(diffed.observation.snapshot.elementList).toHaveLength(2)
      expect(diffed.observation.snapshot.degraded).toBe(false)
    }
  })

  it('computes Milo-ref post-action diffs without passing since to the driver and redacts sensitive values', async () => {
    let clicked = false
    const seenSince: Array<string | undefined> = []
    const adapter = makeFakeAdapter({
      getWindowState: async (win, opts): Promise<RawWindowState> => {
        seenSince.push(opts?.since)
        return {
          snapshotId: clicked ? 'snap-after' : 'snap-before',
          pid: win.pid,
          windowId: win.windowId,
          appName: win.appName,
          windowTitle: win.title,
          degraded: false,
          truncated: false,
          elements: [
            {
              elementIndex: 0n,
              role: 'button',
              depth: 1,
              elementToken: clicked ? 'snap-after:0' : 'snap-before:0',
              label: clicked ? 'Saved' : 'Save',
              enabled: true,
              actions: ['click'],
            },
            {
              elementIndex: 1n,
              role: 'text',
              depth: 1,
              elementToken: clicked ? 'snap-after:1' : 'snap-before:1',
              label: 'One-time code',
              value: clicked ? '654321' : '123456',
              enabled: true,
            },
          ],
        }
      },
      clickElement: async () => {
        clicked = true
        return {
          effect: 'confirmed',
          completion: 'completed',
          route: 'accessibility',
          summary: 'Clicked Save.',
          uncertain: false,
        }
      },
    })

    const manager = new ComputerManager(adapter)
    await manager.openWindow({ turnId: 't-diff-act', expectedWindow: sampleWindow(), visionConfirmed: false })
    const act = await manager.act({
      turnId: 't-diff-act',
      input: { action: 'click', ref: 'c1' },
      visionConfirmed: false,
    })
    expect(act.ok).toBe(true)
    expect(seenSince.every((s) => s === undefined)).toBe(true)
    if (act.ok) {
      expect(act.result.snapshot?.elementList).toHaveLength(2)
      expect(act.result.snapshot?.treeDiff).toContain('button "Saved"')
      expect(act.result.snapshot?.treeDiff).toContain('- button "Save"')
      expect(act.result.snapshot?.treeDiff).not.toContain('654321')
      expect(act.result.snapshot?.treeDiff).not.toContain('123456')
    }
  })

  it('enforces zoom and from_zoom lifecycle, invalidates zoom on fresh snapshots/actions, and validates pointer routes before prompting', async () => {
    const clickCoordsSpy = vi.fn(async (): Promise<ComputerActionOutcome> => ({
      effect: 'confirmed',
      completion: 'completed',
      route: 'synthetic_events',
      summary: 'Clicked zoomed coordinates.',
      uncertain: false,
    }))
    const zoomSpy = vi.fn(async () => ({
      ok: true as const,
      mimeType: 'image/png' as const,
      data: FAKE_PNG_B64,
      width: 200,
      height: 200,
      region: { x1: 100, y1: 100, x2: 200, y2: 200 },
    }))
    const adapter = makeFakeAdapter({
      probe: async () =>
        readyStatus({
          inputModes: {
            accessibility: true,
            windowScopedPointer: true,
            xsendEvent: false,
            hyprlandPlugin: true,
          },
          hyprlandPluginState: 'input_available',
        }),
      clickCoordinates: clickCoordsSpy,
    })
    adapter.zoomRegion = zoomSpy

    const manager = new ComputerManager(adapter)
    await manager.openWindow({ turnId: 't-zoom', expectedWindow: sampleWindow(), visionConfirmed: true })

    // 1. from_zoom without prior zoom fails before approval.
    const noZoomPlan = await manager.planAction('t-zoom', { action: 'click', x: 50, y: 50, fromZoom: true })
    expect(noZoomPlan.ok).toBe(false)
    if (!noZoomPlan.ok) expect(noZoomPlan.error).toContain('computer_snapshot({ zoom })')

    // 2. After zoom, from_zoom succeeds when pointer route is available.
    const zoomed = await manager.zoom({
      turnId: 't-zoom',
      region: { x1: 100, y1: 100, x2: 200, y2: 200 },
    })
    expect(zoomed.ok).toBe(true)

    const validPlan = await manager.planAction('t-zoom', { action: 'click', x: 50, y: 50, fromZoom: true })
    expect(validPlan.ok).toBe(true)

    for (const [x, y] of [[200, 0], [0, 200], [199.6, 0], [0, 199.5], [-1, 0], [0, Infinity], [NaN, 0]] as const) {
      const invalid = await manager.planAction('t-zoom', { action: 'click', x, y, fromZoom: true })
      expect(invalid.ok).toBe(false)
    }
    const edgePlan = await manager.planAction('t-zoom', { action: 'click', x: 199, y: 199, fromZoom: true })
    expect(edgePlan.ok).toBe(true)

    if (!validPlan.ok) throw new Error('Expected a valid zoom plan')
    manager.stagePendingAction('t-zoom', validPlan)
    await manager.zoom({ turnId: 't-zoom', region: { x1: 100, y1: 100, x2: 200, y2: 200 } })
    const changedZoom = await manager.act({
      turnId: 't-zoom',
      input: { action: 'click', x: 50, y: 50, fromZoom: true },
      visionConfirmed: true,
    })
    expect(changedZoom.ok).toBe(false)
    if (!changedZoom.ok) expect(changedZoom.error).toContain('Zoom image changed')
    expect(clickCoordsSpy).not.toHaveBeenCalled()

    // 3. When background pointer route is unavailable, from_zoom is rejected before prompting.
    const blockedAdapter = makeFakeAdapter({
      probe: async () =>
        readyStatus({
          inputModes: {
            accessibility: true,
            windowScopedPointer: false,
            xsendEvent: false,
            hyprlandPlugin: false,
          },
          hyprlandPluginState: 'loaded_disabled',
        }),
    })
    blockedAdapter.zoomRegion = zoomSpy
    const blockedManager = new ComputerManager(blockedAdapter)
    await blockedManager.openWindow({ turnId: 't-zoom-blocked', expectedWindow: sampleWindow(), visionConfirmed: true })
    await blockedManager.zoom({ turnId: 't-zoom-blocked', region: { x1: 100, y1: 100, x2: 200, y2: 200 } })
    const blockedPlan = await blockedManager.planAction('t-zoom-blocked', { action: 'click', x: 50, y: 50, fromZoom: true })
    expect(blockedPlan.ok).toBe(false)

    // 4. Executing a from_zoom click passes fromZoom:true and invalidates the zoom context afterward.
    const clicked = await manager.act({
      turnId: 't-zoom',
      input: { action: 'click', x: 50, y: 50, fromZoom: true },
      visionConfirmed: true,
    })
    expect(clicked.ok).toBe(true)
    expect(clickCoordsSpy).toHaveBeenCalledWith(
      expect.anything(),
      50,
      50,
      's1',
      expect.objectContaining({ fromZoom: true }),
      undefined,
    )

    const staleAfterAct = await manager.planAction('t-zoom', { action: 'click', x: 50, y: 50, fromZoom: true })
    expect(staleAfterAct.ok).toBe(false)

    // 5. Taking a new snapshot also invalidates the zoom context.
    await manager.zoom({
      turnId: 't-zoom',
      region: { x1: 100, y1: 100, x2: 200, y2: 200 },
    })
    await manager.snapshot({ turnId: 't-zoom', visionConfirmed: true })
    const staleAfterSnap = await manager.planAction('t-zoom', { action: 'click', x: 50, y: 50, fromZoom: true })
    expect(staleAfterSnap.ok).toBe(false)
  })

  it('requires the zoom target to match the screenshot window', async () => {
    const popupId = '94321041159999'
    const adapter = makeFakeAdapter()
    const getWindowState = adapter.getWindowState.bind(adapter)
    adapter.getWindowState = async (window, options) => ({
      ...await getWindowState(window, options),
      popups: [{ windowId: popupId, title: 'Context Menu' }],
    })
    const zoomSpy = vi.fn(async () => ({
      ok: true as const,
      mimeType: 'image/png' as const,
      data: FAKE_PNG_B64,
      width: 200,
      height: 200,
      region: { x1: 0, y1: 0, x2: 100, y2: 100 },
    }))
    adapter.zoomRegion = zoomSpy
    const manager = new ComputerManager(adapter)
    const turnId = 't-zoom-window'
    const region = { x1: 0, y1: 0, x2: 100, y2: 100 }
    await manager.openWindow({ turnId, expectedWindow: sampleWindow(), visionConfirmed: true })
    const popupFromMain = await manager.zoom({ turnId, windowId: popupId, region })
    expect(popupFromMain.ok).toBe(false)
    await manager.snapshot({ turnId, windowId: popupId, visionConfirmed: true })
    const mainFromPopup = await manager.zoom({ turnId, region })
    expect(mainFromPopup.ok).toBe(false)
    expect(zoomSpy).not.toHaveBeenCalled()
    expect((await manager.zoom({ turnId, windowId: popupId, region })).ok).toBe(true)
  })

  it.each([new Error('popup window closed'), new Error('window_not_found'), { inner: { errorCode: 'window_closed' } }])('validates popup window_id and refreshes the main window when a popup closes (%s)', async (closedError) => {
    const mainWin = sampleWindow()
    const popupId = '94321041159999'
    let popupOpen = true

    const adapter = makeFakeAdapter({
      getWindowState: async (win): Promise<RawWindowState> => {
        if (win.windowId === popupId) {
          if (!popupOpen) throw closedError
          return {
            snapshotId: 'snap-popup',
            pid: win.pid,
            windowId: popupId,
            appName: win.appName,
            windowTitle: 'Context Menu',
            degraded: false,
            truncated: false,
            elements: [
              { elementIndex: 0n, role: 'menu item', depth: 1, elementToken: 'snap-popup:0', label: 'Duplicate', enabled: true, actions: ['click'] },
            ],
          }
        }
        return {
          snapshotId: 'snap-main',
          pid: win.pid,
          windowId: mainWin.windowId,
          appName: win.appName,
          windowTitle: mainWin.title,
          degraded: false,
          truncated: false,
          popups: popupOpen ? [{ windowId: popupId, title: 'Context Menu' }] : undefined,
          elements: [
            { elementIndex: 0n, role: 'button', depth: 1, elementToken: 'snap-main:0', label: 'Menu', enabled: true, actions: ['click'] },
          ],
        }
      },
      clickElement: async (win): Promise<ComputerActionOutcome> => {
        if (win.windowId === popupId) popupOpen = false
        return {
          effect: 'confirmed',
          completion: 'completed',
          route: 'accessibility',
          summary: 'Clicked Duplicate.',
          uncertain: false,
        }
      },
    })

    const manager = new ComputerManager(adapter)
    await manager.openWindow({ turnId: 't-popup-close', expectedWindow: mainWin, visionConfirmed: false })

    // 1. Unauthorized window_id is rejected before approval.
    const badWinPlan = await manager.planAction('t-popup-close', {
      action: 'click',
      ref: 'c1',
      windowId: '777777777',
    })
    expect(badWinPlan.ok).toBe(false)

    // 2. Using a main-window snapshot ref while targeting the popup windowId is rejected before approval.
    const mismatchPlan = await manager.planAction('t-popup-close', {
      action: 'click',
      ref: 'c1',
      windowId: popupId,
    })
    expect(mismatchPlan.ok).toBe(false)
    if (!mismatchPlan.ok) expect(mismatchPlan.error).toContain('belongs to window')

    // 3. Snapshot the popup, then click its item which closes the popup -> refresh falls back cleanly to main window.
    const popupSnap = await manager.snapshot({ turnId: 't-popup-close', windowId: popupId, visionConfirmed: false })
    expect(popupSnap.ok).toBe(true)
    const popupRef = popupSnap.ok ? popupSnap.observation.snapshot.elementList[0]?.ref : undefined
    expect(popupRef).toBeTruthy()

    const acted = await manager.act({
      turnId: 't-popup-close',
      input: { action: 'click', ref: popupRef, windowId: popupId },
      visionConfirmed: false,
    })
    expect(acted.ok).toBe(true)
    if (acted.ok) {
      expect(acted.result.outcome.effect).toBe('confirmed')
      expect(acted.result.refreshError).toBeUndefined()
      expect(acted.result.snapshot?.window.windowId).toBe(mainWin.windowId)
    }

    // Closed popup is no longer authorized.
    const afterClosePlan = await manager.snapshot({ turnId: 't-popup-close', windowId: popupId, visionConfirmed: false })
    expect(afterClosePlan.ok).toBe(false)
  })

  it('uses clipboard paste for accented foreground typing only after confirmed focus and restores the previous clipboard', async () => {
    let focusSucceeds = true
    let clipboard = 'keep-my-clipboard'
    const pressSpy = vi.fn(async (): Promise<ComputerActionOutcome> => ({
      effect: 'confirmed',
      completion: 'completed',
      route: 'synthetic_events',
      summary: 'Pressed ctrl+v.',
      uncertain: false,
    }))
    const writeClipSpy = vi.fn(async (text: string) => {
      clipboard = text
      return { ok: true as const }
    })
    const adapter = makeFakeAdapter({
      setElementValue: async () => ({
        effect: 'refused',
        completion: 'not_started',
        route: 'accessibility',
        summary: 'EditableText unavailable.',
        uncertain: false,
      }),
      clickElement: async () =>
        focusSucceeds
          ? {
              effect: 'confirmed',
              completion: 'completed',
              route: 'accessibility',
              summary: 'Focused field.',
              uncertain: false,
            }
          : {
              effect: 'refused',
              completion: 'not_started',
              route: 'accessibility',
              summary: 'Could not focus field.',
              uncertain: false,
            },
      typeText: async () => ({
        effect: 'refused',
        completion: 'not_started',
        route: 'synthetic_events',
        errorCode: 'unsupported_layout',
        summary: 'Cannot type non-ASCII character ã.',
        uncertain: false,
      }),
      pressKey: pressSpy,
    })
    adapter.clipboardReadText = async () => ({ ok: true as const, text: clipboard })
    adapter.clipboardWriteText = writeClipSpy

    const manager = new ComputerManager(adapter)
    const opened = await manager.openWindow({ turnId: 't-clip-ok', expectedWindow: sampleWindow(), visionConfirmed: false })
    expect(opened.ok).toBe(true)
    const inputRef = opened.ok
      ? opened.observation.snapshot.elementList.find((e) => e.label === 'Expression')?.ref
      : undefined
    expect(inputRef).toBeTruthy()

    // 1. Focus succeeds -> writes accented text, sends Ctrl+V, and restores previous clipboard.
    const typedOk = await manager.act({
      turnId: 't-clip-ok',
      input: { action: 'type', ref: inputRef, text: 'reunião de ação', deliveryMode: 'foreground' },
      visionConfirmed: false,
    })
    expect(typedOk.ok).toBe(true)
    if (typedOk.ok) {
      expect(typedOk.result.outcome.effect).toBe('confirmed')
      expect(typedOk.result.outcome.summary).toContain('clipboard paste fallback for non-ASCII text')
    }
    expect(pressSpy).toHaveBeenCalledWith(expect.anything(), 'v', ['ctrl'], undefined, { deliveryMode: 'foreground' })
    expect(writeClipSpy).toHaveBeenNthCalledWith(1, 'reunião de ação', undefined)
    expect(writeClipSpy).toHaveBeenNthCalledWith(2, 'keep-my-clipboard', expect.any(AbortSignal))
    expect(clipboard).toBe('keep-my-clipboard')

    // 2. Focus click fails -> never touches clipboard or sends Ctrl+V.
    pressSpy.mockClear()
    writeClipSpy.mockClear()
    focusSucceeds = false
    const nextRef = typedOk.ok
      ? typedOk.result.snapshot?.elementList.find((e) => e.label === 'Expression')?.ref
      : undefined
    expect(nextRef).toBeTruthy()
    const typedBlocked = await manager.act({
      turnId: 't-clip-ok',
      input: { action: 'type', ref: nextRef, text: 'reunião', deliveryMode: 'foreground' },
      visionConfirmed: false,
    })
    expect(typedBlocked.ok).toBe(true)
    if (typedBlocked.ok) {
      expect(typedBlocked.result.outcome.effect).toBe('refused')
    }
    expect(writeClipSpy).not.toHaveBeenCalled()
    expect(pressSpy).not.toHaveBeenCalled()
  })

  it.each(['unavailable', 'error', 'changed', 'restore failure', 'refused restore failure', 'aborted'] as const)(
    'protects clipboard text when the clipboard is %s',
    async (scenario) => {
      let clipboard = 'original'
      let reads = 0
      const controller = new AbortController()
      const write = vi.fn(async (text: string, signal?: AbortSignal) => {
        if (scenario === 'aborted' && text === 'original') expect(signal?.aborted).toBe(false)
        if ((scenario === 'restore failure' || scenario === 'refused restore failure') && text === 'original') return { ok: false as const, error: 'restore failed' }
        clipboard = text
        return { ok: true as const }
      })
      const press = vi.fn(async (): Promise<ComputerActionOutcome> => {
        if (scenario === 'changed') clipboard = 'new external text'
        if (scenario === 'aborted') controller.abort()
        if (scenario === 'refused restore failure') return { effect: 'refused', completion: 'not_started', route: 'synthetic_events', summary: 'Paste refused.', error: 'Paste failed.', uncertain: false }
        return { effect: 'confirmed', completion: 'completed', route: 'synthetic_events', summary: 'Pasted.', uncertain: false }
      })
      const adapter = makeFakeAdapter({
        setElementValue: async () => ({ effect: 'refused', completion: 'not_started', route: 'accessibility', summary: 'Unavailable.', uncertain: false }),
        clickElement: async () => ({ effect: 'confirmed', completion: 'completed', route: 'accessibility', summary: 'Focused.', uncertain: false }),
        typeText: async () => ({ effect: 'refused', completion: 'not_started', route: 'synthetic_events', errorCode: 'unsupported_layout', error: 'Cannot type.', summary: 'Unsupported layout.', uncertain: false }),
        pressKey: press,
      })
      if (scenario !== 'unavailable') {
        adapter.clipboardReadText = async () => {
          reads++
          return scenario === 'error' ? { ok: false as const, error: 'read failed' } : { ok: true as const, text: clipboard }
        }
      }
      adapter.clipboardWriteText = write
      const manager = new ComputerManager(adapter)
      const opened = await manager.openWindow({ turnId: 't-clip-protect', expectedWindow: sampleWindow(), visionConfirmed: false })
      expect(opened.ok).toBe(true)
      const ref = opened.ok ? opened.observation.snapshot.elementList.find((e) => e.label === 'Expression')?.ref : undefined
      const result = await manager.act({ turnId: 't-clip-protect', input: { action: 'type', ref, text: 'ação', deliveryMode: 'foreground' }, visionConfirmed: false, signal: controller.signal })
      expect(result.ok).toBe(true)
      if (!result.ok) return
      if (scenario === 'unavailable' || scenario === 'error') {
        expect(result.result.outcome.effect).toBe('refused')
        expect(result.result.outcome.summary).toContain('clipboard paste unavailable')
        expect(result.result.outcome.error).toContain('clipboard paste unavailable')
        expect(write).not.toHaveBeenCalled()
        expect(press).not.toHaveBeenCalled()
      } else if (scenario === 'changed') {
        expect(reads).toBe(2)
        expect(clipboard).toBe('new external text')
        expect(write).toHaveBeenCalledTimes(1)
      } else if (scenario === 'aborted') {
        expect(controller.signal.aborted).toBe(true)
        expect(clipboard).toBe('original')
        expect(write).toHaveBeenLastCalledWith('original', expect.any(AbortSignal))
      } else {
        expect(result.result.outcome.summary).toContain('could not restore clipboard text: restore failed')
        if (scenario === 'refused restore failure') expect(result.result.outcome.error).toContain('could not restore clipboard text: restore failed')
      }
    },
  )

  it('refuses stale_token recovery when the refreshed candidate is sensitive or belongs to a mismatched pid', async () => {
    let freshPid = 4242
    let freshIsPassword = false
    let scrolls = 0
    const adapter = makeFakeAdapter({
      getWindowState: async (win): Promise<RawWindowState> => ({
        snapshotId: `snap-${scrolls}`,
        pid: scrolls === 0 ? win.pid : freshPid,
        windowId: win.windowId,
        appName: win.appName,
        windowTitle: win.title,
        degraded: false,
        truncated: false,
        elements: [
          {
            elementIndex: 0n,
            role: 'button',
            depth: 1,
            elementToken: `snap-${scrolls}:0`,
            label: 'Seven',
            enabled: true,
            actions: ['click'],
            ...(scrolls > 0 && freshIsPassword ? { isPassword: true } : {}),
          },
        ],
      }),
      scroll: async () => {
        scrolls += 1
        return {
          effect: 'refused',
          completion: 'not_started',
          route: 'accessibility',
          errorCode: 'stale_token',
          summary: 'stale token',
          uncertain: false,
        }
      },
    })

    const manager = new ComputerManager(adapter)

    // 1. Fresh candidate becomes sensitive (isPassword=true) -> refuses auto-recovery.
    freshIsPassword = true
    const openedSens = await manager.openWindow({
      turnId: 't-stale-sens',
      expectedWindow: sampleWindow(),
      visionConfirmed: false,
    })
    expect(openedSens.ok).toBe(true)
    const sensAct = await manager.act({
      turnId: 't-stale-sens',
      input: { action: 'scroll', direction: 'down', ref: openedSens.ok ? openedSens.observation.snapshot.elementList[0]?.ref : undefined },
      visionConfirmed: false,
    })
    expect(sensAct.ok).toBe(true)
    if (sensAct.ok) expect(sensAct.result.recoveredStaleRef).toBeUndefined()
    expect(scrolls).toBe(1)

    // 2. Mismatched pid on the fresh snapshot -> refuses auto-recovery.
    scrolls = 0
    freshIsPassword = false
    freshPid = 9999
    const openedPid = await manager.openWindow({
      turnId: 't-stale-pid',
      expectedWindow: sampleWindow(),
      visionConfirmed: false,
    })
    expect(openedPid.ok).toBe(true)
    const pidAct = await manager.act({
      turnId: 't-stale-pid',
      input: { action: 'scroll', direction: 'down', ref: openedPid.ok ? openedPid.observation.snapshot.elementList[0]?.ref : undefined },
      visionConfirmed: false,
    })
    expect(pidAct.ok).toBe(true)
    if (pidAct.ok) expect(pidAct.result.recoveredStaleRef).toBeUndefined()
    expect(scrolls).toBe(1)
  })

  it('retries once on initial degraded/sparse AT-SPI capture and rejects post-menu targets in a single batch', async () => {
    let calls = 0
    const adapter = makeFakeAdapter({
      getWindowState: async (win): Promise<RawWindowState> => {
        calls += 1
        if (calls === 1) {
          return {
            snapshotId: 'snap-sparse',
            pid: win.pid,
            windowId: win.windowId,
            appName: win.appName,
            windowTitle: win.title,
            elements: [],
            degraded: true,
            degradedReason: 'AT-SPI tree still initializing',
            truncated: false,
          }
        }
        return {
          snapshotId: 'snap-populated',
          pid: win.pid,
          windowId: win.windowId,
          appName: win.appName,
          windowTitle: win.title,
          elements: [
            { elementIndex: 0n, role: 'button', depth: 1, elementToken: 'snap-populated:0', label: 'Open', enabled: true, actions: ['click'] },
            { elementIndex: 1n, role: 'button', depth: 1, elementToken: 'snap-populated:1', label: 'Close', enabled: true, actions: ['click'] },
          ],
          degraded: false,
          truncated: false,
        }
      },
    })
    adapter.invokeMenu = vi.fn(async (): Promise<ComputerActionOutcome> => ({
      effect: 'confirmed',
      completion: 'completed',
      route: 'accessibility',
      summary: 'Invoked File > Open.',
      uncertain: false,
    }))

    const manager = new ComputerManager(adapter)
    const opened = await manager.openWindow({
      turnId: 't-lazy-retry',
      expectedWindow: sampleWindow(),
      visionConfirmed: false,
    })
    expect(opened.ok).toBe(true)
    expect(calls).toBe(2)
    if (opened.ok) {
      expect(opened.observation.snapshot.degraded).toBe(false)
      expect(opened.observation.snapshot.elementList).toHaveLength(2)
    }

    // Batch targeting another element after action:'menu' must be rejected before prompting.
    const badBatch = await manager.planAction('t-lazy-retry', {
      steps: [
        { action: 'menu', menuPath: ['File', 'Open'] },
        { action: 'click', ref: 'c1' },
      ],
    })
    expect(badBatch.ok).toBe(false)
    if (!badBatch.ok) expect(badBatch.error).toContain('cannot target a different element')
  })

  it('keeps unknown toolResultToOutcome errors uncertain while classifying pre-dispatch codes as refused', () => {
    const unknownErr = toolResultToOutcome({
      text: 'driver timed out after dispatch',
      images: [],
      isError: true,
      degraded: false,
      rawJson: '{}',
      errorCode: 'dispatch_timeout',
    })
    expect(unknownErr.effect).toBe('unverifiable')
    expect(unknownErr.completion).toBe('unknown')
    expect(unknownErr.uncertain).toBe(true)

    const preDispatchErr = toolResultToOutcome({
      text: 'target window is XWayland',
      images: [],
      isError: true,
      degraded: false,
      rawJson: '{}',
      errorCode: 'client_xwayland',
    })
    expect(preDispatchErr.effect).toBe('refused')
    expect(preDispatchErr.completion).toBe('not_started')
    expect(preDispatchErr.uncertain).toBe(false)
  })

  it('rejects verify exists:false in tool schema and validates tokenless ref clicks during planAction', async () => {
    const adapter = makeFakeAdapter({
      getWindowState: async (win): Promise<RawWindowState> => ({
        snapshotId: 'snap-notoken',
        pid: win.pid,
        windowId: win.windowId,
        appName: win.appName,
        windowTitle: win.title,
        elements: [
          { elementIndex: 0n, role: 'button', depth: 1, label: 'Run', enabled: true, frame: { x: 10, y: 10, width: 40, height: 20 } },
        ],
        degraded: false,
        truncated: false,
        screenshot: {
          mimeType: 'image/png',
          data: 'ZmFrZQ==',
          width: 400,
          height: 300,
          frameValid: false,
        },
      }),
    })
    const manager = new ComputerManager(adapter)
    const tools = createComputerTools(manager)
    const actTool = tools.find((t) => t.name === 'computer_act')!
    const parsedFalse = actTool.schema.safeParse({
      action: 'click',
      ref: 'c1',
      verify: { role: 'dialog', exists: false },
    })
    expect(parsedFalse.success).toBe(false)

    const opened = await manager.openWindow({
      turnId: 't-tokenless-plan',
      expectedWindow: sampleWindow(),
      visionConfirmed: true,
    })
    expect(opened.ok).toBe(true)
    const planned = await manager.planAction('t-tokenless-plan', {
      action: 'click',
      ref: opened.ok ? opened.observation.snapshot.elementList[0]?.ref : undefined,
    })
    expect(planned.ok).toBe(false)
    if (!planned.ok) expect(planned.error).toContain('no valid window screenshot')
  })

  it('short-circuits type stale_token straight to recovery without calling typeElement', async () => {
    let setCalls = 0
    const typeElement = vi.fn(async (): Promise<ComputerActionOutcome> => ({
      effect: 'confirmed',
      completion: 'completed',
      route: 'accessibility',
      summary: 'typed',
      uncertain: false,
    }))
    let snapSeq = 0
    const adapter = makeFakeAdapter({
      getWindowState: async (win): Promise<RawWindowState> => {
        snapSeq += 1
        const id = `snap-type-${snapSeq}`
        return {
          snapshotId: id,
          pid: win.pid,
          windowId: win.windowId,
          appName: win.appName,
          windowTitle: win.title,
          elements: [
            { elementIndex: 0n, role: 'text box', depth: 1, elementToken: `${id}:0`, label: 'Notes', enabled: true, actions: ['set_value'] },
          ],
          elementsComplete: true,
          degraded: false,
          truncated: false,
        }
      },
      setElementValue: async (_win, token, value): Promise<ComputerActionOutcome> => {
        setCalls += 1
        if (setCalls === 1) {
          return {
            effect: 'refused',
            completion: 'not_started',
            route: 'accessibility',
            errorCode: 'stale_token',
            summary: `stale token ${token}`,
            uncertain: false,
          }
        }
        return {
          effect: 'confirmed',
          completion: 'completed',
          route: 'accessibility',
          summary: `set "${value}" on ${token}`,
          uncertain: false,
        }
      },
    })
    adapter.typeElement = typeElement
    const manager = new ComputerManager(adapter)
    const opened = await manager.openWindow({
      turnId: 't-type-stale',
      expectedWindow: sampleWindow(),
      visionConfirmed: false,
    })
    expect(opened.ok).toBe(true)
    const act = await manager.act({
      turnId: 't-type-stale',
      input: { action: 'type', ref: opened.ok ? opened.observation.snapshot.elementList[0]?.ref : undefined, text: 'hello' },
      visionConfirmed: false,
    })
    expect(act.ok).toBe(true)
    if (act.ok) {
      expect(act.result.recoveredStaleRef).toBe(true)
      expect(act.result.outcome.effect).toBe('confirmed')
    }
    expect(setCalls).toBe(2)
    expect(typeElement).not.toHaveBeenCalled()
  })

  it.each(['unchanged identity', 'different index', 'different depth', 'different label', 'duplicate identity'])(
    'confirms accessibility typing by readback only for an unambiguous target (%s)',
    async (identity) => {
      let snapSeq = 0
      let currentValue = ''
      const adapter = makeFakeAdapter({
        getWindowState: async (win): Promise<RawWindowState> => {
          snapSeq += 1
          const id = `snap-noop-${snapSeq}`
          const afterTyping = currentValue !== ''
          const element = {
            elementIndex: afterTyping && identity === 'different index' ? 1n : 0n,
            role: 'text box',
            depth: afterTyping && identity === 'different depth' ? 2 : 1,
            elementToken: `${id}:0`,
            label: afterTyping && identity === 'different label' ? 'Different editor' : 'Editor',
            value: currentValue,
            enabled: true,
            actions: ['set_value'],
          }
          return {
            snapshotId: id,
            pid: win.pid,
            windowId: win.windowId,
            appName: win.appName,
            windowTitle: win.title,
            elements: afterTyping && identity === 'duplicate identity'
              ? [element, { ...element, elementToken: `${id}:duplicate` }]
              : [element],
            elementsComplete: true,
            degraded: false,
            truncated: false,
          }
        },
        setElementValue: async (_win, _token, value): Promise<ComputerActionOutcome> => {
          currentValue = value
          return {
            effect: 'suspected_noop',
            completion: 'unknown',
            route: 'accessibility',
            summary: 'Set value returned suspected_noop.',
            uncertain: true,
          }
        },
      })
      const manager = new ComputerManager(adapter)
      const opened = await manager.openWindow({
        turnId: 't-noop-upgrade',
        expectedWindow: sampleWindow(),
        visionConfirmed: false,
      })
      expect(opened.ok).toBe(true)
      const ref = opened.ok ? opened.observation.snapshot.elementList[0]!.ref : ''
      const act = await manager.act({
        turnId: 't-noop-upgrade',
        input: { action: 'type', ref, text: 'Hello from omawrite!' },
        visionConfirmed: false,
      })
      expect(act.ok).toBe(true)
      if (act.ok) {
        const confirmed = identity === 'unchanged identity'
        expect(act.result.outcome.effect).toBe(confirmed ? 'confirmed' : 'suspected_noop')
        expect(act.result.outcome.completion).toBe(confirmed ? 'completed' : 'unknown')
        expect(act.result.outcome.uncertain).toBe(!confirmed)
        expect(Boolean(act.result.outcome.evidence?.some((e) => e.kind === 'value_readback'))).toBe(confirmed)
      }
    },
  )

  it('does not mark computer_run stopped_early on clean suspected_noop accessibility actions with a refreshed capture', async () => {
    const runCase = async (options: { withError?: boolean; failRefresh?: boolean }) => {
      let snapSeq = 0
      let acted = false
      const adapter = makeFakeAdapter({
        getWindowState: async (win): Promise<RawWindowState> => {
          snapSeq += 1
          if (options.failRefresh && acted) {
            throw new Error('Refresh failed')
          }
          const id = `snap-sn-${snapSeq}`
          return {
            snapshotId: id,
            pid: win.pid,
            windowId: win.windowId,
            appName: win.appName,
            windowTitle: win.title,
            elements: [
              {
                elementIndex: 0n,
                role: 'text box',
                depth: 1,
                elementToken: `${id}:0`,
                label: 'Editor',
                value: '',
                enabled: true,
                actions: ['set_value'],
              },
            ],
            elementsComplete: true,
            degraded: false,
            truncated: false,
          }
        },
        setElementValue: async (): Promise<ComputerActionOutcome> => {
          acted = true
          return {
            effect: 'suspected_noop',
            completion: 'unknown',
            route: 'accessibility',
            summary: 'Set value returned suspected_noop.',
            uncertain: true,
            ...(options.withError ? { error: 'atspi_write_failed' } : {}),
          }
        },
      })
      const manager = new ComputerManager(adapter)
      const registry = createToolRegistry({ computer: manager })
      const ctx = {
        cwd: process.cwd(),
        turnId: `turn-sn-${Math.random().toString(36).slice(2)}`,
        computer: manager,
        computerAllowed: true,
        visionConfirmed: false,
        signal: new AbortController().signal,
      }
      await registry.get('computer_open')!.execute({ windowId: '94321041156240' }, ctx)

      let callIdx = 0
      let runResult = ''
      const provider: Provider = {
        id: 'fake',
        stream: async function* (): AsyncIterable<StreamEvent> {
          callIdx += 1
          if (callIdx === 1) {
            yield { type: 'tool-call', id: 'tc-run', name: 'computer_run', args: { goal: 'Write text' } }
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          if (callIdx === 2) {
            yield { type: 'tool-call', id: 'tc-type', name: 'computer_act', args: { action: 'type', ref: 'c1', text: 'abc' } }
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          if (callIdx === 3) {
            yield { type: 'text', delta: 'STATUS: COMPLETED\nChecked result.' }
            yield { type: 'done', finishReason: 'stop' }
            return
          }
          yield { type: 'text', delta: 'Done.' }
          yield { type: 'done', finishReason: 'stop' }
        },
      }
      for await (const ev of runAgent({
        provider,
        model: 'fake',
        system: 'Outer',
        tools: registry.specs(),
        registry,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Write text' }] }],
        permission: { policy: new DefaultPermissionPolicy({ mode: 'yolo' }), ask: async () => ({ allowed: true }) },
        context: ctx,
      })) {
        if (ev.type === 'tool-end' && ev.name === 'computer_run') runResult = ev.result
      }
      return runResult
    }

    expect(await runCase({})).toContain('[completed]')
    expect(await runCase({ withError: true })).toContain('[stopped_early (action refused or uncertain delivery)]')
    expect(await runCase({ failRefresh: true })).toContain('[stopped_early (action refused or uncertain delivery)]')
  })

  it('parses STATUS: PARTIAL and STATUS: BLOCKED in computer_run and strips the status line from Summary', async () => {
    const runWithFinalText = async (innerText: string) => {
      const manager = new ComputerManager(makeFakeAdapter())
      const registry = createToolRegistry({ computer: manager })
      const ctx = {
        cwd: process.cwd(),
        turnId: `turn-status-${Math.random().toString(36).slice(2)}`,
        computer: manager,
        computerAllowed: true,
        visionConfirmed: false,
        signal: new AbortController().signal,
      }
      await registry.get('computer_open')!.execute({ windowId: '94321041156240' }, ctx)

      let callIdx = 0
      let liveContent = ''
      let isError = false
      const provider: Provider = {
        id: 'fake',
        stream: async function* (req: ChatRequest): AsyncIterable<StreamEvent> {
          callIdx += 1
          if (callIdx === 1) {
            yield { type: 'tool-call', id: 'tc-run', name: 'computer_run', args: { goal: 'Calculate 1+2' } }
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          if (callIdx === 2) {
            yield { type: 'text', delta: innerText }
            yield { type: 'done', finishReason: 'stop' }
            return
          }
          const toolMsg = req.messages.find((m) => m.role === 'tool')
          const part = toolMsg?.content.find((p) => p.type === 'tool-result' && p.name === 'computer_run')
          if (part && part.type === 'tool-result') liveContent = part.content
          yield { type: 'text', delta: 'Done.' }
          yield { type: 'done', finishReason: 'stop' }
        },
      }
      for await (const ev of runAgent({
        provider,
        model: 'fake',
        system: 'Outer',
        tools: registry.specs(),
        registry,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Calculate' }] }],
        permission: { policy: new DefaultPermissionPolicy({ mode: 'yolo' }), ask: async () => ({ allowed: true }) },
        context: ctx,
      })) {
        if (ev.type === 'tool-end' && ev.name === 'computer_run') isError = ev.isError
      }
      return { content: liveContent, isError }
    }

    const partial = await runWithFinalText('Entered 1+2, Equals not clicked yet.\nSTATUS: PARTIAL')
    expect(partial.isError).toBe(false)
    expect(partial.content).toContain('Status: partial (goal not yet finished)')
    expect(partial.content).toContain('Summary: Entered 1+2, Equals not clicked yet.')
    expect(partial.content).not.toContain('STATUS: PARTIAL')

    const blocked = await runWithFinalText('status: blocked\nForeground permission is required.')
    expect(blocked.isError).toBe(true)
    expect(blocked.content).toContain('Status: blocked')
    expect(blocked.content).toContain('Summary: Foreground permission is required.')
    expect(blocked.content).not.toContain('status: blocked')

    for (const text of ['Done.', 'STATUS: DONE', 'STATUS: COMPLETED\nDone.\nSTATUS: BLOCKED']) {
      const missing = await runWithFinalText(text)
      expect(missing.isError).toBe(true)
      expect(missing.content).toContain('Status: stopped_early (missing or invalid completion status)')
    }
  })

  it.each([
    { problem: 'uncertain delivery', status: 'stopped_early (action refused or uncertain delivery)', dispatches: 1 },
    { problem: 'verification failed', status: 'stopped_early (action verification failed)', dispatches: 1 },
    { problem: 'snapshot failed', status: 'stopped_early (snapshot failed)', dispatches: 1 },
    { problem: 'pre-dispatch refusal', status: 'completed', dispatches: 2 },
  ])('reports $problem consistently in the desktop run result', async ({ problem, status, dispatches }) => {
    const confirmed: ComputerActionOutcome = {
      effect: 'confirmed', completion: 'completed', route: 'accessibility', summary: 'Clicked.', uncertain: false,
    }
    const clickElement = vi.fn(async (): Promise<ComputerActionOutcome> => confirmed)
    if (problem === 'uncertain delivery') {
      clickElement.mockResolvedValueOnce({
        effect: 'unverifiable', completion: 'unknown', route: 'accessibility',
        summary: 'Click failed.', uncertain: true, error: 'AT-SPI timed out.',
      })
    } else if (problem === 'pre-dispatch refusal') {
      clickElement.mockResolvedValueOnce({
        effect: 'refused', completion: 'not_started', route: 'accessibility', summary: 'Refused.', uncertain: false,
      })
    }
    const adapter = makeFakeAdapter({ clickElement })
    adapter.verifyState = async () => ({
      status: 'unsatisfied', stable: false, elapsedMs: 0, samples: 1, details: [],
    })
    const manager = new ComputerManager(adapter)
    const turnId = 'turn-run-outcome'
    const opened = await manager.openWindow({ turnId, expectedWindow: sampleWindow(), visionConfirmed: false })
    expect(opened.ok).toBe(true)
    const snapshot = vi.spyOn(manager, 'snapshot')
    if (problem === 'snapshot failed') {
      snapshot.mockResolvedValueOnce({ ok: false, error: 'Could not read the window.' })
    }

    let round = 0
    const provider: Provider = {
      id: 'fake',
      stream: async function* (): AsyncIterable<StreamEvent> {
        round += 1
        if (round === 1) {
          yield {
            type: 'tool-call', id: 'first-action', name: 'computer_act',
            args: {
              action: 'click', ref: 'c3',
              ...(problem === 'verification failed' ? { verify: { label_contains: 'Result' } } : {}),
            },
          }
          yield { type: 'done', finishReason: 'tool_calls' }
        } else if (round === 2) {
          yield problem === 'snapshot failed'
            ? { type: 'tool-call', id: 'check-snapshot', name: 'computer_snapshot', args: {} }
            : {
                type: 'tool-call', id: 'second-action', name: 'computer_act',
                args: {
                  action: 'click',
                  ref: manager.currentSnapshot(turnId)?.elementList.find((element) => element.label === 'Seven')?.ref,
                },
              }
          yield { type: 'done', finishReason: 'tool_calls' }
        } else {
          yield { type: 'text', delta: 'STATUS: COMPLETED\nDone.' }
          yield { type: 'done', finishReason: 'stop' }
        }
      },
    }
    const result = await executeComputerRun({
      manager, provider, model: 'fake', visionConfirmed: false, cwd: process.cwd(), turnId,
      goal: 'Click a button and verify the result', maxSteps: 4, deliveryMode: 'background',
    })

    expect(clickElement).toHaveBeenCalledTimes(dispatches)
    expect(result.content).toContain(`Status: ${status}`)
    expect(result.persistedContent).toContain(`[${status}]`)
    expect(result.isError).toBe(status !== 'completed')
  })

  it('redacts secrets inside computer_run.goal when sanitizing tool args for persistence', () => {
    const fakeKey = `sk-${'ant-api03-abcdefghijklmnopqrstuvwxyz0123456789'}`
    const sanitized = sanitizeToolArgsForPersistence('computer_run', {
      goal: `Paste ${fakeKey} into the token field`,
      app: 'Notes',
      delivery_mode: 'background',
    }) as Record<string, unknown>

    expect(typeof sanitized.goal).toBe('string')
    expect(sanitized.goal).not.toContain(fakeKey)
    expect(sanitized.app).toBe('Notes')
    expect(sanitized.delivery_mode).toBe('background')
  })

  it('keeps normal computer_list queries while redacting secrets and rejects literal [redacted] queries', async () => {
    const fakeKey = `sk-${'ant-api03-abcdefghijklmnopqrstuvwxyz0123456789'}`
    expect(sanitizeToolArgsForPersistence('computer_list', { query: 'firefox' })).toEqual({ query: 'firefox' })
    const secretQuery = sanitizeToolArgsForPersistence('computer_list', { query: fakeKey }) as Record<string, unknown>
    expect(secretQuery.query).not.toContain(fakeKey)

    const manager = new ComputerManager(makeFakeAdapter())
    const registry = createToolRegistry({ computer: manager })
    const ctx = {
      cwd: process.cwd(),
      turnId: 'turn-redacted-query',
      computer: manager,
      computerAllowed: true,
      visionConfirmed: false,
      signal: new AbortController().signal,
    }
    const listRes = await registry.get('computer_list')!.execute({ query: '[redacted]' }, ctx)
    expect(listRes.isError).toBe(true)
    expect(listRes.content).toContain('persistence placeholder')

    const snapRes = await registry.get('computer_snapshot')!.execute({ query: '[redacted]' }, ctx)
    expect(snapRes.isError).toBe(true)
    expect(snapRes.content).toContain('persistence placeholder')
  })

  it('formats Hyprland focus arguments for Lua and classic fallback and rejects invalid window ids', () => {
    const valid = formatHyprlandFocusArgs('94643913108144')
    expect(valid.ok).toBe(true)
    if (valid.ok) {
      expect(valid.hexAddress).toBe('0x561400d22ab0')
      expect(valid.luaArg).toBe('hl.dsp.focus({ window = "address:0x561400d22ab0" })')
      expect(valid.classicArgs).toEqual(['focuswindow', 'address:0x561400d22ab0'])
    }

    const invalid = formatHyprlandFocusArgs('0x561400d22ab0')
    expect(invalid.ok).toBe(false)
    if (!invalid.ok) {
      expect(invalid.error).toContain('Cannot map windowId')
    }
  })

  it('focuses Hyprland windows before foreground clicks and never focuses in background mode', async () => {
    const callOrder: string[] = []
    const adapter = makeFakeAdapter({
      clickCoordinates: async (_win, _x, _y, _cap, opts): Promise<ComputerActionOutcome> => {
        callOrder.push(`click:${opts?.deliveryMode}`)
        return {
          effect: 'confirmed',
          completion: 'completed',
          route: 'synthetic_events',
          summary: 'Clicked coordinates.',
          uncertain: false,
        }
      },
    })
    const focuser = vi.fn(async () => {
      callOrder.push('focus')
      return { ok: true as const }
    })
    const manager = new ComputerManager(adapter, { hyprlandWindowFocuser: focuser })

    const opened = await manager.openWindow({
      turnId: 'turn-fg-focus',
      expectedWindow: sampleWindow(),
      visionConfirmed: true,
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return

    const bgRes = await manager.act({
      turnId: 'turn-fg-focus',
      input: {
        action: 'click',
        x: 50,
        y: 60,
        captureId: opened.observation.snapshot.captureId,
        deliveryMode: 'background',
      },
      visionConfirmed: true,
    })
    expect(bgRes.ok).toBe(true)
    expect(focuser).not.toHaveBeenCalled()
    expect(callOrder).toEqual(['click:background'])

    if (!bgRes.ok || !bgRes.result.snapshot) return
    const fgRes = await manager.act({
      turnId: 'turn-fg-focus',
      input: {
        action: 'click',
        x: 50,
        y: 60,
        captureId: bgRes.result.snapshot.captureId,
        deliveryMode: 'foreground',
      },
      visionConfirmed: true,
    })
    expect(fgRes.ok).toBe(true)
    expect(focuser).toHaveBeenCalledTimes(1)
    expect(callOrder).toEqual(['click:background', 'focus', 'click:foreground'])
  })

  it('reports cross-workspace Hyprland refusals instead of claiming the target is busy', async () => {
    const inspectCrossWorkspace = vi.fn(async () => ({
      activeWorkspaceId: 2,
      windowWorkspaceId: 1,
      focused: false,
      differentWorkspace: true,
    }))
    const failFocus = vi.fn(async () => ({
      ok: false as const,
      error: 'Hyprland did not focus the target window.',
    }))

    const adapter = makeFakeAdapter({
      clickCoordinates: async (_win, _x, _y, _cap, opts): Promise<ComputerActionOutcome> => {
        if (opts?.deliveryMode === 'foreground') {
          return {
            effect: 'refused',
            completion: 'not_started',
            route: 'synthetic_events',
            summary: 'Foreground click refused.',
            errorCode: 'foreground_unavailable',
            error: 'foreground_unavailable (primary_target_busy): foreground_primary_binding',
            uncertain: false,
          }
        }
        return {
          effect: 'refused',
          completion: 'not_started',
          route: 'synthetic_events',
          summary: 'Background click refused.',
          errorCode: 'primary_target_busy',
          error: 'primary_target_busy',
          uncertain: false,
        }
      },
    })

    const manager = new ComputerManager(adapter, {
      hyprlandWindowFocuser: failFocus,
      hyprlandWorkspaceInspector: inspectCrossWorkspace,
    })

    const opened = await manager.openWindow({
      turnId: 'turn-cross-ws',
      expectedWindow: sampleWindow(),
      visionConfirmed: true,
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return

    const bgRes = await manager.act({
      turnId: 'turn-cross-ws',
      input: {
        action: 'click',
        x: 50,
        y: 60,
        captureId: opened.observation.snapshot.captureId,
        deliveryMode: 'background',
      },
      visionConfirmed: true,
    })
    expect(bgRes.ok).toBe(true)
    if (!bgRes.ok) return
    expect(bgRes.result.outcome.hint).toContain(
      'Hyprland workspace 1 while workspace 2 is active (which commonly triggers primary_target_busy)',
    )
    expect(bgRes.result.outcome.hint).toContain('delivery_mode: "foreground"')
    expect(bgRes.result.outcome.hint).not.toContain('The target or input lane is busy')
    expect(bgRes.result.outcome.failureCategory).toBe('target_busy')

    if (!bgRes.result.snapshot) return
    const fgRes = await manager.act({
      turnId: 'turn-cross-ws',
      input: {
        action: 'click',
        x: 50,
        y: 60,
        captureId: bgRes.result.snapshot.captureId,
        deliveryMode: 'foreground',
      },
      visionConfirmed: true,
    })
    expect(fgRes.ok).toBe(true)
    if (!fgRes.ok) return
    expect(failFocus).toHaveBeenCalledTimes(1)
    expect(fgRes.result.outcome.hint).toContain(
      'Hyprland workspace 1 while workspace 2 is active, and Hyprland could not bring it forward',
    )
    expect(fgRes.result.outcome.hint).not.toContain('The target or input lane is busy')
    expect(fgRes.result.outcome.failureCategory).toBe('foreground_primary_binding')
  })

  it('aborts before clicking when signal aborts or lease is revoked during hyprlandWindowFocuser', async () => {
    const clickCoordinates = vi.fn(async (): Promise<ComputerActionOutcome> => ({
      effect: 'confirmed',
      completion: 'completed',
      route: 'synthetic_events',
      summary: 'Clicked coordinates.',
      uncertain: false,
    }))
    const controller = new AbortController()
    let revokeAction: (() => void) | null = null
    const abortingFocuser = vi.fn(async () => {
      controller.abort()
      return { ok: true as const }
    })
    const adapter = makeFakeAdapter({ clickCoordinates })
    const manager = new ComputerManager(adapter, { hyprlandWindowFocuser: abortingFocuser })

    const opened = await manager.openWindow({
      turnId: 'turn-abort-focus',
      expectedWindow: sampleWindow(),
      visionConfirmed: true,
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return

    const abortedRes = await manager.act({
      turnId: 'turn-abort-focus',
      input: {
        action: 'click',
        x: 50,
        y: 60,
        captureId: opened.observation.snapshot.captureId,
        deliveryMode: 'foreground',
      },
      signal: controller.signal,
      visionConfirmed: true,
    })
    expect(abortedRes.ok).toBe(false)
    if (!abortedRes.ok) expect(abortedRes.error).toContain('cancelled')
    expect(abortingFocuser).toHaveBeenCalledTimes(1)
    expect(clickCoordinates).not.toHaveBeenCalled()

    const revokingFocuser = vi.fn(async () => {
      revokeAction?.()
      return { ok: true as const }
    })
    const manager2 = new ComputerManager(adapter, { hyprlandWindowFocuser: revokingFocuser })
    const opened2 = await manager2.openWindow({
      turnId: 'turn-revoke-focus',
      expectedWindow: sampleWindow(),
      visionConfirmed: true,
    })
    expect(opened2.ok).toBe(true)
    if (!opened2.ok) return
    revokeAction = () => manager2.releaseTurn('turn-revoke-focus')

    const revokedRes = await manager2.act({
      turnId: 'turn-revoke-focus',
      input: {
        action: 'click',
        x: 50,
        y: 60,
        captureId: opened2.observation.snapshot.captureId,
        deliveryMode: 'foreground',
      },
      visionConfirmed: true,
    })
    expect(revokedRes.ok).toBe(false)
    if (!revokedRes.ok) expect(revokedRes.error).toContain('cancelled')
    expect(revokingFocuser).toHaveBeenCalledTimes(1)
    expect(clickCoordinates).not.toHaveBeenCalled()
  })

  it('does not falsely upgrade suspected_noop when occurrence was pre-existing or window changed', async () => {
    let snapSeq = 0
    let currentValue = 'already hello'
    let returnedWindowId = sampleWindow().windowId
    const adapter = makeFakeAdapter({
      getWindowState: async (win): Promise<RawWindowState> => {
        snapSeq += 1
        const id = `snap-noop-guard-${snapSeq}`
        return {
          snapshotId: id,
          pid: win.pid,
          windowId: returnedWindowId,
          appName: win.appName,
          windowTitle: win.title,
          elements: [
            {
              elementIndex: 0n,
              role: 'text box',
              depth: 1,
              elementToken: `${id}:0`,
              label: 'Editor',
              value: currentValue,
              enabled: true,
              actions: ['set_value'],
            },
          ],
          elementsComplete: true,
          degraded: false,
          truncated: false,
        }
      },
      setElementValue: async (): Promise<ComputerActionOutcome> => {
        currentValue = 'already hello!'
        return {
          effect: 'suspected_noop',
          completion: 'unknown',
          route: 'accessibility',
          summary: 'Set value returned suspected_noop.',
          uncertain: true,
        }
      },
    })
    const manager = new ComputerManager(adapter)
    const opened = await manager.openWindow({
      turnId: 't-noop-guard-1',
      expectedWindow: sampleWindow(),
      visionConfirmed: false,
    })
    expect(opened.ok).toBe(true)
    const ref = opened.ok ? opened.observation.snapshot.elementList[0]!.ref : ''
    const act = await manager.act({
      turnId: 't-noop-guard-1',
      input: { action: 'type', ref, text: 'hello' },
      visionConfirmed: false,
    })
    expect(act.ok).toBe(true)
    if (act.ok) {
      expect(act.result.outcome.effect).toBe('suspected_noop')
    }

    // Even when text matches cleanly, a different window id must not confirm.
    currentValue = ''
    returnedWindowId = sampleWindow().windowId
    const adapter2 = makeFakeAdapter({
      getWindowState: async (win): Promise<RawWindowState> => {
        snapSeq += 1
        const id = `snap-noop-guard-w-${snapSeq}`
        return {
          snapshotId: id,
          pid: win.pid,
          windowId: returnedWindowId,
          appName: win.appName,
          windowTitle: win.title,
          elements: [
            {
              elementIndex: 0n,
              role: 'text box',
              depth: 1,
              elementToken: `${id}:0`,
              label: 'Editor',
              value: currentValue,
              enabled: true,
              actions: ['set_value'],
            },
          ],
          elementsComplete: true,
          degraded: false,
          truncated: false,
        }
      },
      setElementValue: async (): Promise<ComputerActionOutcome> => {
        currentValue = 'fresh text'
        returnedWindowId = '999999'
        return {
          effect: 'suspected_noop',
          completion: 'unknown',
          route: 'accessibility',
          summary: 'Set value returned suspected_noop.',
          uncertain: true,
        }
      },
    })
    const manager2 = new ComputerManager(adapter2)
    const opened2 = await manager2.openWindow({
      turnId: 't-noop-guard-2',
      expectedWindow: sampleWindow(),
      visionConfirmed: false,
    })
    expect(opened2.ok).toBe(true)
    const ref2 = opened2.ok ? opened2.observation.snapshot.elementList[0]!.ref : ''
    const act2 = await manager2.act({
      turnId: 't-noop-guard-2',
      input: { action: 'type', ref: ref2, text: 'fresh text' },
      visionConfirmed: false,
    })
    expect(act2.ok).toBe(true)
    if (act2.ok) {
      expect(act2.result.outcome.effect).toBe('suspected_noop')
    }
  })

  it('classifies foreground_primary_binding separately from target_busy with honest Wayland seat guidance', () => {
    const classified = classifyComputerFailure(
      {
        errorCode: 'foreground_unavailable',
        error: 'foreground_unavailable (primary_target_busy): foreground_primary_binding',
        summary: 'Foreground click refused.',
      },
      { appName: 'firefox', action: 'click', deliveryMode: 'foreground' },
    )
    expect(classified?.category).toBe('foreground_primary_binding')
    expect(classified?.hint).toContain('Wayland seat binding')
    expect(classified?.hint).toContain('delivery_mode: "background"')
    expect(classified?.hint).not.toContain('The target or input lane is busy')
    expect(classified?.hint).not.toContain('wait until the user finishes interacting')
  })

  it('falls back once from foreground to background on not_started foreground_primary_binding click refusal', async () => {
    const modes: Array<string | undefined> = []
    const adapter = makeFakeAdapter({
      clickCoordinates: async (_win, _x, _y, _cap, opts): Promise<ComputerActionOutcome> => {
        modes.push(opts?.deliveryMode)
        if (opts?.deliveryMode === 'foreground') {
          return {
            effect: 'refused',
            completion: 'not_started',
            route: 'synthetic_events',
            summary: 'Foreground click refused.',
            errorCode: 'foreground_unavailable',
            error: 'foreground_unavailable (primary_target_busy): foreground_primary_binding',
            uncertain: false,
          }
        }
        return {
          effect: 'confirmed',
          completion: 'completed',
          route: 'synthetic_events',
          summary: 'Background click succeeded.',
          uncertain: false,
        }
      },
    })
    const manager = new ComputerManager(adapter, {
      hyprlandWindowFocuser: async () => ({ ok: true as const }),
    })
    const opened = await manager.openWindow({
      turnId: 't-fg-primary-fallback',
      expectedWindow: sampleWindow(),
      visionConfirmed: true,
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return

    const res = await manager.act({
      turnId: 't-fg-primary-fallback',
      input: {
        action: 'click',
        x: 50,
        y: 60,
        captureId: opened.observation.snapshot.captureId,
        deliveryMode: 'foreground',
      },
      visionConfirmed: true,
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(modes).toEqual(['foreground', 'background'])
    expect(res.result.outcome.effect).toBe('confirmed')
    expect(res.result.outcome.failureCategory).toBeUndefined()
    expect(res.result.outcome.hint).toBeUndefined()
    expect(res.result.outcome.summary).toContain('fell back to background after foreground seat guard refusal')
  })

  it('does not fall back from foreground_primary_binding when completion is not not_started or the action is aborted', async () => {
    const unknownModes: Array<string | undefined> = []
    const unknownAdapter = makeFakeAdapter({
      clickCoordinates: async (_win, _x, _y, _cap, opts): Promise<ComputerActionOutcome> => {
        unknownModes.push(opts?.deliveryMode)
        return {
          effect: 'refused',
          completion: 'unknown',
          route: 'synthetic_events',
          summary: 'Foreground click outcome unknown.',
          errorCode: 'foreground_unavailable',
          error: 'foreground_unavailable (primary_target_busy): foreground_primary_binding',
          uncertain: true,
        }
      },
    })
    const manager1 = new ComputerManager(unknownAdapter, {
      hyprlandWindowFocuser: async () => ({ ok: true as const }),
    })
    const opened1 = await manager1.openWindow({
      turnId: 't-fg-primary-unknown',
      expectedWindow: sampleWindow(),
      visionConfirmed: true,
    })
    expect(opened1.ok).toBe(true)
    if (!opened1.ok) return
    const res1 = await manager1.act({
      turnId: 't-fg-primary-unknown',
      input: {
        action: 'click',
        x: 50,
        y: 60,
        captureId: opened1.observation.snapshot.captureId,
        deliveryMode: 'foreground',
      },
      visionConfirmed: true,
    })
    expect(res1.ok).toBe(true)
    expect(unknownModes).toEqual(['foreground'])

    const abortController = new AbortController()
    const abortModes: Array<string | undefined> = []
    const abortAdapter = makeFakeAdapter({
      clickCoordinates: async (_win, _x, _y, _cap, opts): Promise<ComputerActionOutcome> => {
        abortModes.push(opts?.deliveryMode)
        abortController.abort()
        return {
          effect: 'refused',
          completion: 'not_started',
          route: 'synthetic_events',
          summary: 'Foreground click refused.',
          errorCode: 'foreground_unavailable',
          error: 'foreground_unavailable (primary_target_busy): foreground_primary_binding',
          uncertain: false,
        }
      },
    })
    const manager2 = new ComputerManager(abortAdapter, {
      hyprlandWindowFocuser: async () => ({ ok: true as const }),
    })
    const opened2 = await manager2.openWindow({
      turnId: 't-fg-primary-abort',
      expectedWindow: sampleWindow(),
      visionConfirmed: true,
    })
    expect(opened2.ok).toBe(true)
    if (!opened2.ok) return
    const res2 = await manager2.act({
      turnId: 't-fg-primary-abort',
      input: {
        action: 'click',
        x: 50,
        y: 60,
        captureId: opened2.observation.snapshot.captureId,
        deliveryMode: 'foreground',
      },
      visionConfirmed: true,
      signal: abortController.signal,
    })
    expect(res2.ok).toBe(true)
    expect(abortModes).toEqual(['foreground'])
  })

  it('preserves foreground_primary_binding classification and notes fallback failure when background also refuses', async () => {
    const adapter = makeFakeAdapter({
      clickCoordinates: async (_win, _x, _y, _cap, opts): Promise<ComputerActionOutcome> => {
        if (opts?.deliveryMode === 'foreground') {
          return {
            effect: 'refused',
            completion: 'not_started',
            route: 'synthetic_events',
            summary: 'Foreground click refused.',
            errorCode: 'foreground_unavailable',
            error: 'foreground_unavailable (primary_target_busy): foreground_primary_binding',
            uncertain: false,
          }
        }
        return {
          effect: 'refused',
          completion: 'not_started',
          route: 'synthetic_events',
          summary: 'Background click refused.',
          errorCode: 'background_unavailable',
          error: 'background_unavailable: no seat',
          uncertain: false,
        }
      },
    })
    const manager = new ComputerManager(adapter, {
      hyprlandWindowFocuser: async () => ({ ok: true as const }),
      hyprlandWorkspaceInspector: async () => ({
        activeWorkspaceId: 1,
        windowWorkspaceId: 1,
        focused: true,
        differentWorkspace: false,
      }),
    })
    const opened = await manager.openWindow({
      turnId: 't-fg-primary-both-refuse',
      expectedWindow: sampleWindow(),
      visionConfirmed: true,
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return

    const res = await manager.act({
      turnId: 't-fg-primary-both-refuse',
      input: {
        action: 'click',
        x: 50,
        y: 60,
        captureId: opened.observation.snapshot.captureId,
        deliveryMode: 'foreground',
      },
      visionConfirmed: true,
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.result.outcome.failureCategory).toBe('foreground_primary_binding')
    expect(res.result.outcome.hint).toContain('Wayland seat binding')
    expect(res.result.outcome.summary).toContain('background fallback failed: background_unavailable: no seat')
    expect(res.result.outcome.error).toContain('background fallback failed: background_unavailable: no seat')
  })

  it('falls back to virtual pointer clickDesktopCoordinates on focused primary-monitor window when foreground hits foreground_primary_binding and background hits primary_target_busy', async () => {
    const desktopClick = vi.fn(async (): Promise<ComputerActionOutcome> => ({
      effect: 'confirmed',
      completion: 'completed',
      route: 'global_input',
      summary: 'Clicked desktop coordinates via virtual pointer.',
      uncertain: false,
    }))
    const adapter = makeFakeAdapter({
      getWindowState: async (win): Promise<RawWindowState> => ({
        snapshotId: 's-vp-1',
        pid: win.pid,
        windowId: win.windowId,
        appName: win.appName,
        windowTitle: win.title,
        elements: [],
        degraded: false,
        truncated: false,
        screenshot: {
          mimeType: 'image/png',
          data: FAKE_PNG_B64,
          width: 800,
          height: 1000,
          frameValid: true,
          scale: 2,
          windowBounds: { x: 100, y: 200, width: 400, height: 500 },
        },
      }),
      clickCoordinates: async (_win, _x, _y, _cap, opts): Promise<ComputerActionOutcome> => {
        if (opts?.deliveryMode === 'foreground') {
          return {
            effect: 'refused',
            completion: 'not_started',
            route: 'synthetic_events',
            summary: 'Foreground click refused.',
            errorCode: 'foreground_unavailable',
            error: 'foreground_unavailable (primary_target_busy): foreground_primary_binding',
            uncertain: false,
          }
        }
        return {
          effect: 'refused',
          completion: 'not_started',
          route: 'synthetic_events',
          summary: 'Background click refused.',
          errorCode: 'primary_target_busy',
          error: 'primary_target_busy',
          uncertain: false,
        }
      },
      clickDesktopCoordinates: desktopClick,
    })
    const inspector = vi.fn(async () => ({
      activeWorkspaceId: 1,
      windowWorkspaceId: 1,
      focused: true,
      differentWorkspace: false,
      monitorId: 0,
      monitorBounds: { x: 0, y: 0, width: 1920, height: 1080 },
      windowBounds: { x: 120, y: 240, width: 400, height: 500 },
    }))
    const manager = new ComputerManager(adapter, {
      hyprlandWindowFocuser: async () => ({ ok: true as const }),
      hyprlandWorkspaceInspector: inspector,
    })
    const opened = await manager.openWindow({
      turnId: 't-vp-ok',
      expectedWindow: sampleWindow(),
      visionConfirmed: true,
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return

    const res = await manager.act({
      turnId: 't-vp-ok',
      input: {
        action: 'click',
        x: 100,
        y: 200,
        count: 2,
        captureId: opened.observation.snapshot.captureId,
        deliveryMode: 'foreground',
      },
      visionConfirmed: true,
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(inspector).toHaveBeenCalledTimes(1)
    // desktopX = 120 + 100 / 2 = 170, desktopY = 240 + 200 / 2 = 340
    expect(desktopClick).toHaveBeenCalledWith(170, 340, { button: 'left', count: 2 }, undefined)
    expect(res.result.usedPixelCoords).toBe(true)
    expect(res.result.outcome.effect).toBe('confirmed')
    expect(res.result.outcome.failureCategory).toBeUndefined()
    expect(res.result.outcome.hint).toBeUndefined()
    expect(res.result.outcome.summary).toContain('fell back to virtual pointer after foreground seat guard refusal')
    expect(res.result.outcome.summary).not.toContain('foreground_primary_binding')
  })

  it('blocks virtual-pointer fallback when safety preconditions fail', async () => {
    const runGuardCase = async (options: {
      wsInfo: {
        activeWorkspaceId: number | null
        windowWorkspaceId: number | null
        focused: boolean
        differentWorkspace: boolean
        monitorId?: number | null
        monitorBounds?: { x: number; y: number; width: number; height: number }
        windowBounds?: { x: number; y: number; width: number; height: number }
      }
      x?: number
      y?: number
      button?: 'left' | 'right' | 'middle'
      abortInInspector?: boolean
      screenshot?: { width: number; height: number; scale?: number }
      omitOriginalError?: boolean
    }) => {
      const desktopClick = vi.fn(async (): Promise<ComputerActionOutcome> => ({
        effect: 'confirmed',
        completion: 'completed',
        route: 'global_input',
        summary: 'Should not run.',
        uncertain: false,
      }))
      const ac = new AbortController()
      const adapter = makeFakeAdapter({
        ...(options.screenshot
          ? {
              getWindowState: async (win): Promise<RawWindowState> => ({
                snapshotId: 'snap-guard',
                pid: win.pid,
                windowId: win.windowId,
                appName: win.appName,
                windowTitle: win.title,
                elements: [],
                degraded: false,
                truncated: false,
                screenshot: {
                  mimeType: 'image/png',
                  data: FAKE_PNG_B64,
                  width: options.screenshot!.width,
                  height: options.screenshot!.height,
                  frameValid: true,
                  ...(options.screenshot!.scale !== undefined ? { scale: options.screenshot!.scale } : {}),
                },
              }),
            }
          : {}),
        clickCoordinates: async (_win, _x, _y, _cap, opts): Promise<ComputerActionOutcome> => {
          if (opts?.deliveryMode === 'foreground') {
            return {
              effect: 'refused',
              completion: 'not_started',
              route: 'synthetic_events',
              summary: 'Foreground click refused: foreground_primary_binding.',
              errorCode: 'foreground_unavailable',
              ...(options.omitOriginalError
                ? {}
                : { error: 'foreground_unavailable (primary_target_busy): foreground_primary_binding' }),
              uncertain: false,
            }
          }
          return {
            effect: 'refused',
            completion: 'not_started',
            route: 'synthetic_events',
            summary: 'Background click refused.',
            errorCode: 'primary_target_busy',
            error: 'primary_target_busy',
            uncertain: false,
          }
        },
        clickDesktopCoordinates: desktopClick,
      })
      const manager = new ComputerManager(adapter, {
        hyprlandWindowFocuser: async () => ({ ok: true as const }),
        hyprlandWorkspaceInspector: async () => {
          if (options.abortInInspector) ac.abort()
          return options.wsInfo
        },
      })
      const opened = await manager.openWindow({
        turnId: 't-vp-guard',
        expectedWindow: sampleWindow(),
        visionConfirmed: true,
      })
      expect(opened.ok).toBe(true)
      if (!opened.ok) throw new Error('open failed')
      const res = await manager.act({
        turnId: 't-vp-guard',
        input: {
          action: 'click',
          x: options.x ?? 50,
          y: options.y ?? 60,
          ...(options.button ? { button: options.button } : {}),
          captureId: opened.observation.snapshot.captureId,
          deliveryMode: 'foreground',
        },
        visionConfirmed: true,
        ...(options.abortInInspector ? { signal: ac.signal } : {}),
      })
      return { res, desktopClick }
    }

    const baseBounds = { x: 100, y: 100, width: 400, height: 500 }
    const primaryMonitorBounds = { x: 0, y: 0, width: 1920, height: 1080 }

    // (a) Not focused
    const unfocused = await runGuardCase({
      wsInfo: { activeWorkspaceId: 1, windowWorkspaceId: 1, focused: false, differentWorkspace: false, monitorId: 0, monitorBounds: primaryMonitorBounds, windowBounds: baseBounds },
    })
    expect(unfocused.desktopClick).not.toHaveBeenCalled()
    expect(unfocused.res.ok && unfocused.res.result.outcome.failureCategory).toBe('foreground_primary_binding')
    expect(unfocused.res.ok && unfocused.res.result.outcome.error).toContain('virtual-pointer fallback failed:')

    // (a2) Different workspace
    const diffWs = await runGuardCase({
      wsInfo: { activeWorkspaceId: 2, windowWorkspaceId: 1, focused: true, differentWorkspace: true, monitorId: 0, monitorBounds: primaryMonitorBounds, windowBounds: baseBounds },
    })
    expect(diffWs.desktopClick).not.toHaveBeenCalled()
    expect(diffWs.res.ok && diffWs.res.result.outcome.error).toContain('virtual-pointer fallback failed:')

    const unknownWorkspace = await runGuardCase({
      wsInfo: { activeWorkspaceId: null, windowWorkspaceId: 1, focused: true, differentWorkspace: false, monitorId: 0, monitorBounds: primaryMonitorBounds, windowBounds: baseBounds },
    })
    expect(unknownWorkspace.desktopClick).not.toHaveBeenCalled()

    // (b) Secondary monitor
    const secondaryMon = await runGuardCase({
      wsInfo: { activeWorkspaceId: 1, windowWorkspaceId: 1, focused: true, differentWorkspace: false, monitorId: 1, monitorBounds: { x: 1920, y: 0, width: 1920, height: 1080 }, windowBounds: baseBounds },
    })
    expect(secondaryMon.desktopClick).not.toHaveBeenCalled()
    expect(secondaryMon.res.ok && secondaryMon.res.result.outcome.error).toContain('secondary monitor 1')

    // (b2) Primary monitor bounds missing or non-zero origin
    const nonZeroOrigin = await runGuardCase({
      wsInfo: { activeWorkspaceId: 1, windowWorkspaceId: 1, focused: true, differentWorkspace: false, monitorId: 0, monitorBounds: { x: 100, y: 0, width: 1920, height: 1080 }, windowBounds: baseBounds },
    })
    expect(nonZeroOrigin.desktopClick).not.toHaveBeenCalled()
    expect(nonZeroOrigin.res.ok && nonZeroOrigin.res.result.outcome.error).toContain('primary monitor bounds')

    // (b3) Partially off-screen / spanning window whose mapped point exceeds primary monitor bounds
    const offPrimaryMonitor = await runGuardCase({
      x: 350,
      y: 60,
      wsInfo: {
        activeWorkspaceId: 1,
        windowWorkspaceId: 1,
        focused: true,
        differentWorkspace: false,
        monitorId: 0,
        monitorBounds: primaryMonitorBounds,
        windowBounds: { x: 1700, y: 100, width: 400, height: 500 },
      },
    })
    expect(offPrimaryMonitor.desktopClick).not.toHaveBeenCalled()
    expect(offPrimaryMonitor.res.ok && offPrimaryMonitor.res.result.outcome.error).toContain('outside primary monitor bounds')

    // (c) Missing live window bounds (must not fall back to stale screenshot or parent window bounds)
    const missingLiveBounds = await runGuardCase({
      wsInfo: { activeWorkspaceId: 1, windowWorkspaceId: 1, focused: true, differentWorkspace: false, monitorId: 0, monitorBounds: primaryMonitorBounds },
      omitOriginalError: true,
    })
    expect(missingLiveBounds.desktopClick).not.toHaveBeenCalled()
    expect(missingLiveBounds.res.ok && missingLiveBounds.res.result.outcome.error).toContain('live window bounds are unavailable')

    // (c2) Unverified / mismatched screenshot scale (missing scale with 800x1000 capture vs 400x500 live bounds)
    const scaleMismatch = await runGuardCase({
      screenshot: { width: 800, height: 1000 },
      wsInfo: { activeWorkspaceId: 1, windowWorkspaceId: 1, focused: true, differentWorkspace: false, monitorId: 0, monitorBounds: primaryMonitorBounds, windowBounds: baseBounds },
    })
    expect(scaleMismatch.desktopClick).not.toHaveBeenCalled()
    expect(scaleMismatch.res.ok && scaleMismatch.res.result.outcome.error).toContain('does not match live window bounds')

    // (d) Right click
    const rightClick = await runGuardCase({
      button: 'right',
      wsInfo: { activeWorkspaceId: 1, windowWorkspaceId: 1, focused: true, differentWorkspace: false, monitorId: 0, monitorBounds: primaryMonitorBounds, windowBounds: baseBounds },
    })
    expect(rightClick.desktopClick).not.toHaveBeenCalled()
    expect(rightClick.res.ok && rightClick.res.result.outcome.error).toContain('background fallback failed:')

    // (e) Aborted during hyprlandWorkspaceInspector
    const aborted = await runGuardCase({
      abortInInspector: true,
      wsInfo: { activeWorkspaceId: 1, windowWorkspaceId: 1, focused: true, differentWorkspace: false, monitorId: 0, monitorBounds: primaryMonitorBounds, windowBounds: baseBounds },
    })
    expect(aborted.desktopClick).not.toHaveBeenCalled()
    expect(aborted.res.ok).toBe(false)
  })

  it('prefers ref coordinates over explicit x/y during virtual-pointer fallback on mixed inputs', async () => {
    const desktopClick = vi.fn(async (): Promise<ComputerActionOutcome> => ({
      effect: 'confirmed',
      completion: 'completed',
      route: 'global_input',
      summary: 'Clicked via virtual pointer.',
      uncertain: false,
    }))
    const adapter = makeFakeAdapter({
      getWindowState: async (win): Promise<RawWindowState> => ({
        snapshotId: 'snap-ref-precedence',
        pid: win.pid,
        windowId: win.windowId,
        appName: win.appName,
        windowTitle: win.title,
        elements: [
          {
            elementIndex: 0n,
            role: 'button',
            depth: 1,
            label: 'Update',
            enabled: true,
            screenshotFrame: { x: 40, y: 80, width: 20, height: 20 },
          },
        ],
        degraded: false,
        truncated: false,
        screenshot: {
          mimeType: 'image/png',
          data: FAKE_PNG_B64,
          width: 400,
          height: 500,
          frameValid: true,
          scale: 1,
        },
      }),
      clickCoordinates: async (_win, _x, _y, _cap, opts): Promise<ComputerActionOutcome> => ({
        effect: 'refused',
        completion: 'not_started',
        route: 'synthetic_events',
        summary: 'Click refused.',
        errorCode: opts?.deliveryMode === 'foreground' ? 'foreground_unavailable' : 'primary_target_busy',
        error:
          opts?.deliveryMode === 'foreground'
            ? 'foreground_unavailable (primary_target_busy): foreground_primary_binding'
            : 'primary_target_busy',
        uncertain: false,
      }),
      clickDesktopCoordinates: desktopClick,
    })
    const manager = new ComputerManager(adapter, {
      hyprlandWindowFocuser: async () => ({ ok: true as const }),
      hyprlandWorkspaceInspector: async () => ({
        activeWorkspaceId: 1,
        windowWorkspaceId: 1,
        focused: true,
        differentWorkspace: false,
        monitorId: 0,
        monitorBounds: { x: 0, y: 0, width: 1920, height: 1080 },
        windowBounds: { x: 100, y: 200, width: 400, height: 500 },
      }),
    })
    const opened = await manager.openWindow({
      turnId: 't-vp-ref-prec',
      expectedWindow: sampleWindow(),
      visionConfirmed: true,
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return

    const res = await manager.act({
      turnId: 't-vp-ref-prec',
      input: {
        action: 'click',
        ref: 'c1',
        x: 350,
        y: 450,
        captureId: opened.observation.snapshot.captureId,
        deliveryMode: 'foreground',
      },
      visionConfirmed: true,
    })
    expect(res.ok).toBe(true)
    // Center of screenshotFrame {x:40, y:80, w:20, h:20} is (50, 90) -> desktop (150, 290), NOT (450, 650)
    expect(desktopClick).toHaveBeenCalledWith(150, 290, { button: 'left', count: undefined }, undefined)
  })

  it('does not mark computer_run stopped_early on AT-SPI unverifiable click with benign unknown-outcome advisory', async () => {
    const runAtspiCase = async (errorText: string) => {
      const adapter = makeFakeAdapter({
        clickElement: async (): Promise<ComputerActionOutcome> => ({
          effect: 'unverifiable',
          completion: 'unknown',
          route: 'accessibility',
          summary: 'AT-SPI click dispatched.',
          uncertain: true,
          error: errorText,
        }),
      })
      const manager = new ComputerManager(adapter)
      const registry = createToolRegistry({ computer: manager })
      const ctx = {
        cwd: process.cwd(),
        turnId: `atspi-advisory-${errorText.length}`,
        computer: manager,
        computerAllowed: true,
        visionConfirmed: false,
        signal: new AbortController().signal,
      }
      await registry.get('computer_open')!.execute({ windowId: '94321041156240' }, ctx)

      let callIdx = 0
      let runResult = ''
      const provider: Provider = {
        id: 'fake',
        stream: async function* (): AsyncIterable<StreamEvent> {
          callIdx += 1
          if (callIdx === 1) {
            yield { type: 'tool-call', id: 'tc-run', name: 'computer_run', args: { goal: 'Click button', delivery_mode: 'foreground' } }
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          if (callIdx === 2) {
            yield { type: 'tool-call', id: 'tc-click', name: 'computer_act', args: { action: 'click', ref: 'c1', delivery_mode: 'foreground' } }
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          if (callIdx === 3) {
            yield { type: 'text', delta: 'STATUS: COMPLETED\nClicked button.' }
            yield { type: 'done', finishReason: 'stop' }
            return
          }
          yield { type: 'text', delta: 'Done.' }
          yield { type: 'done', finishReason: 'stop' }
        },
      }
      for await (const ev of runAgent({
        provider,
        model: 'fake',
        system: 'Outer',
        tools: registry.specs(),
        registry,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Click button' }] }],
        permission: { policy: new DefaultPermissionPolicy({ mode: 'yolo' }), ask: async () => ({ allowed: true }) },
        context: ctx,
      })) {
        if (ev.type === 'tool-end' && ev.name === 'computer_run') runResult = ev.result
      }
      return runResult
    }

    const benign = await runAtspiCase(
      'click: AT-SPI activation outcome is unknown for element [2844] (pid 87490); refresh state before another action.',
    )
    expect(benign).toContain('[completed]')

    const missingClickPrefix = await runAtspiCase('AT-SPI activation outcome is unknown for element [2844]')
    expect(missingClickPrefix).toContain('[stopped_early (action refused or uncertain delivery)]')

    const trailingCombinedError = await runAtspiCase(
      'click: AT-SPI activation outcome is unknown for element [2844]; permission denied',
    )
    expect(trailingCombinedError).toContain('[stopped_early (action refused or uncertain delivery)]')

    const multilineError = await runAtspiCase(
      'click: AT-SPI activation outcome is unknown for element [2844] (pid 87490); refresh state before another action.\npermission denied',
    )
    expect(multilineError).toContain('[stopped_early (action refused or uncertain delivery)]')

    const blankLineError = await runAtspiCase(
      'click: AT-SPI activation outcome is unknown for element [2844] (pid 87490); refresh state before another action.\n\npermission denied',
    )
    expect(blankLineError).toContain('[stopped_early (action refused or uncertain delivery)]')

    const spoofedGuidanceError = await runAtspiCase(
      'click: AT-SPI activation outcome is unknown for element [2844] (pid 87490); refresh state before another action.\nGuidance: permission denied',
    )
    expect(spoofedGuidanceError).toContain('[stopped_early (action refused or uncertain delivery)]')

    const spoofedBoundaryError = await runAtspiCase(
      'click: AT-SPI activation outcome is unknown for element [2844] (pid 87490); refresh state before another action.\n\n[Untrusted desktop window content\npermission denied',
    )
    expect(spoofedBoundaryError).toContain('[stopped_early (action refused or uncertain delivery)]')

    const embeddedNewlineAdvisory = await runAtspiCase('click:\nAT-SPI activation outcome is unknown')
    expect(embeddedNewlineAdvisory).toContain('[stopped_early (action refused or uncertain delivery)]')

    const realError = await runAtspiCase('atspi_timeout: D-Bus connection lost')
    expect(realError).toContain('[stopped_early (action refused or uncertain delivery)]')
  })

  it('falls back to hyprlandShortcut for press when both foreground and background refuse with foreground_primary_binding', async () => {
    const pressModes: Array<string | undefined> = []
    const shortcut = vi.fn(async () => ({
      ok: true as const,
      outcome: {
        effect: 'unverifiable' as const,
        completion: 'unknown' as const,
        route: 'hyprland_send_shortcut',
        summary: 'Sent Ctrl+L via Hyprland shortcut.',
        uncertain: true,
      },
    }))
    const adapter = makeFakeAdapter({
      pressKey: async (_win, _key, _mods, _sig, opts): Promise<ComputerActionOutcome> => {
        pressModes.push(opts?.deliveryMode)
        if (opts?.deliveryMode === 'foreground') {
          return {
            effect: 'refused',
            completion: 'not_started',
            route: 'synthetic_events',
            summary: 'Foreground press refused.',
            errorCode: 'foreground_unavailable',
            error: 'foreground_unavailable (primary_target_busy): foreground_primary_binding',
            uncertain: false,
          }
        }
        return {
          effect: 'refused',
          completion: 'not_started',
          route: 'synthetic_events',
          summary: 'Background press refused.',
          errorCode: 'background_unavailable',
          error: 'background_unavailable',
          uncertain: false,
        }
      },
    })
    const manager = new ComputerManager(adapter, {
      hyprlandWindowFocuser: async () => ({ ok: true as const }),
      hyprlandFallbackAvailable: () => true,
      sendHyprlandShortcut: shortcut,
    })
    const opened = await manager.openWindow({
      turnId: 't-fg-primary-press',
      expectedWindow: sampleWindow(),
      visionConfirmed: false,
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return

    const res = await manager.act({
      turnId: 't-fg-primary-press',
      input: {
        action: 'press',
        key: 'l',
        modifiers: ['ctrl'],
        deliveryMode: 'foreground',
      },
      visionConfirmed: false,
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(pressModes).toEqual(['foreground', 'background'])
    expect(shortcut).toHaveBeenCalledTimes(1)
    expect(res.result.outcome.route).toBe('hyprland_send_shortcut')
    expect(res.result.outcome.failureCategory).toBeUndefined()
    expect(res.result.outcome.hint).toBeUndefined()
    expect(res.result.outcome.summary).toContain('fell back to Hyprland shortcut after foreground seat guard refusal')
  })

  it('completes computer_run on suspected_noop accessibility outcome with foreground escalation category and refreshed state', async () => {
    const win = sampleWindow({ appName: 'omawrite', title: 'Untitled' })
    const adapter = makeFakeAdapter({
      listWindows: async () => [win],
      clickElement: async (): Promise<ComputerActionOutcome> => ({
        effect: 'suspected_noop',
        completion: 'unknown',
        route: 'accessibility',
        summary: 'AT-SPI activation returned suspected_noop.',
        uncertain: true,
        escalation: { target: 'foreground', reason: 'suspected_noop' },
      }),
    })
    const manager = new ComputerManager(adapter)
    const opened = await manager.openWindow({
      turnId: 't-omawrite-noop',
      expectedWindow: win,
      visionConfirmed: false,
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return

    const provider = scriptedProvider([
      () => [
        { type: 'tool-call', id: 'c1', name: 'computer_act', args: { action: 'click', ref: 'c1' } },
        { type: 'done', finishReason: 'tool_calls' },
      ],
      () => [
        { type: 'text', delta: 'STATUS: COMPLETED\nVerified the change in the refreshed snapshot.' },
        { type: 'done', finishReason: 'stop' },
      ],
    ])

    const result = await executeComputerRun({
      manager,
      provider,
      model: 'fake',
      visionConfirmed: false,
      cwd: process.cwd(),
      turnId: 't-omawrite-noop',
      goal: 'Toggle option',
      maxSteps: 4,
      deliveryMode: 'background',
    })
    expect(result.isError).toBe(false)
    expect(result.persistedContent).toContain('[completed]')
    expect(result.persistedContent).not.toContain('[stopped_early')
  })

  it('guides away from multi-key batches when stopped early on hyprland_send_shortcut', async () => {
    const shortcut = vi.fn(async () => ({
      ok: true as const,
      outcome: {
        effect: 'unverifiable' as const,
        completion: 'unknown' as const,
        route: 'hyprland_send_shortcut',
        summary: 'Sent key via Hyprland shortcut.',
        uncertain: true,
      },
    }))
    const adapter = makeFakeAdapter({
      pressKey: async (): Promise<ComputerActionOutcome> => ({
        effect: 'refused',
        completion: 'not_started',
        route: 'synthetic_events',
        summary: 'Press refused.',
        errorCode: 'foreground_unavailable',
        error: 'foreground_unavailable (primary_target_busy): foreground_primary_binding',
        uncertain: false,
      }),
    })
    const manager = new ComputerManager(adapter, {
      hyprlandWindowFocuser: async () => ({ ok: true as const }),
      hyprlandFallbackAvailable: () => true,
      sendHyprlandShortcut: shortcut,
    })
    const opened = await manager.openWindow({
      turnId: 't-hypr-batch',
      expectedWindow: sampleWindow(),
      visionConfirmed: false,
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return

    const res = await manager.act({
      turnId: 't-hypr-batch',
      input: {
        steps: [
          { action: 'press', key: '7', deliveryMode: 'foreground' },
          { action: 'press', key: '8', deliveryMode: 'foreground' },
        ],
      },
      visionConfirmed: false,
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.result.stoppedEarly).toBe(true)
    expect(res.result.outcome.route).toBe('hyprland_send_shortcut')
    expect(res.result.outcome.hint).toContain('Multi-key batches stop after the first key on this window')
    expect(res.result.outcome.hint).toContain('individual AT-SPI button clicks (ref) or single key presses')
  })

  it('includes privacy-safe diagnostic tags in persisted computer_act and computer_run summaries', async () => {
    const secretWin = sampleWindow({ title: 'Secret Note' })
    const adapter = makeFakeAdapter({
      listWindows: async () => [secretWin],
      pressKey: async (): Promise<ComputerActionOutcome> => ({
        effect: 'refused',
        completion: 'not_started',
        route: 'synthetic_events',
        summary: 'Press refused.',
        errorCode: 'background_unavailable',
        failureCategory: 'background_unavailable',
        uncertain: false,
      }),
      typeText: async (_win, _el, _text): Promise<ComputerActionOutcome> => ({
        effect: 'suspected_noop',
        completion: 'unknown',
        route: 'accessibility',
        summary: 'Typed text',
        uncertain: true,
      }),
    })
    const manager = new ComputerManager(adapter)
    const opened = await manager.openWindow({
      turnId: 't-diag',
      expectedWindow: secretWin,
      visionConfirmed: false,
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return

    const tools = new Map(createComputerTools(manager).map((t) => [t.name, t]))
    const actTool = tools.get('computer_act')!

    const batchRes = await actTool.execute(
      {
        steps: [
          { action: 'press', key: 'a' },
          { action: 'press', key: 'b' },
          { action: 'press', key: 'c' },
        ],
      },
      { cwd: process.cwd(), signal: new AbortController().signal, turnId: 't-diag', computerAllowed: true },
    )
    expect(batchRes.persistedContent).toContain('steps=1/3')
    expect(batchRes.persistedContent).not.toContain('Secret Note')

    let noteValue = ''
    const readbackManager = new ComputerManager(
      makeFakeAdapter({
        getWindowState: async (win): Promise<RawWindowState> => ({
          snapshotId: noteValue ? 's2' : 's1',
          pid: win.pid,
          windowId: win.windowId,
          appName: win.appName,
          windowTitle: win.title,
          elements: [
            {
              elementIndex: 0n,
              role: 'text box',
              depth: 1,
              elementToken: 'tok-note',
              label: 'Note',
              value: noteValue,
              enabled: true,
              actions: ['click'],
              frame: { x: 10, y: 10, width: 120, height: 30 },
            },
          ],
          degraded: false,
          truncated: false,
        }),
        setElementValue: async (): Promise<ComputerActionOutcome> => {
          noteValue = 'super-secret-typed-value'
          return {
            effect: 'suspected_noop',
            completion: 'unknown',
            route: 'accessibility',
            summary: 'Typed text',
            uncertain: true,
            escalation: { target: 'foreground', reason: 'suspected_noop' },
          }
        },
      }),
    )
    const diagOpen = await readbackManager.openWindow({
      turnId: 't-diag-cat',
      expectedWindow: sampleWindow(),
      visionConfirmed: false,
    })
    expect(diagOpen.ok).toBe(true)
    const catRes = await executeComputerAct(
      readbackManager,
      { action: 'type', ref: 'c1', text: 'super-secret-typed-value' },
      { cwd: process.cwd(), signal: new AbortController().signal, turnId: 't-diag-cat', computerAllowed: true },
    )
    expect(catRes.toolResult.persistedContent).toContain('(background_unavailable)')
    expect(catRes.toolResult.persistedContent).toContain('readback=confirmed')
    expect(catRes.toolResult.persistedContent).not.toContain('super-secret-typed-value')

    const overrideAdapter = makeFakeAdapter({
      clickElement: async (): Promise<ComputerActionOutcome> => ({
        effect: 'refused',
        completion: 'not_started',
        route: 'accessibility',
        summary: 'Refused',
        errorCode: 'background_unavailable',
        error: 'background_unavailable',
        uncertain: false,
      }),
    })
    const overrideManager = new ComputerManager(overrideAdapter)
    await overrideManager.openWindow({
      turnId: 't-diag-override',
      expectedWindow: sampleWindow(),
      visionConfirmed: false,
    })
    const provider = scriptedProvider([
      () => [
        { type: 'tool-call', id: 'o1', name: 'computer_act', args: { action: 'click', ref: 'c1' } },
        { type: 'done', finishReason: 'tool_calls' },
      ],
      () => [
        { type: 'text', delta: 'STATUS: COMPLETED\nDone.' },
        { type: 'done', finishReason: 'stop' },
      ],
    ])
    const runRes = await executeComputerRun({
      manager: overrideManager,
      provider,
      model: 'fake',
      visionConfirmed: false,
      cwd: process.cwd(),
      turnId: 't-diag-override',
      goal: 'Click button',
      maxSteps: 4,
      deliveryMode: 'background',
    })
    expect(runRes.persistedContent).toContain('[stopped_early (action refused or uncertain delivery)]')
    expect(runRes.persistedContent).toContain('model_reported=completed')

    // Failed computer_act paths (!res.ok and thrown exception) persist privacy-safe summaries without raw errors
    const notOkRes = await executeComputerAct(
      manager,
      { action: 'click', ref: 'c999' },
      { cwd: process.cwd(), signal: new AbortController().signal, turnId: 't-diag', computerAllowed: true },
    )
    expect(notOkRes.toolResult.isError).toBe(true)
    expect(notOkRes.toolResult.persistedContent).toBe('computer_act (click) failed')

    const throwingManager = {
      act: async () => {
        throw new Error('sensitive-window-error: Secret Note')
      },
    } as unknown as ComputerManager
    const thrownRes = await executeComputerAct(
      throwingManager,
      { action: 'click', ref: 'c1' },
      { cwd: process.cwd(), signal: new AbortController().signal, turnId: 't-diag', computerAllowed: true },
    )
    expect(thrownRes.toolResult.isError).toBe(true)
    expect(thrownRes.toolResult.persistedContent).toBe('computer_act (click) failed')
    expect(thrownRes.toolResult.persistedContent).not.toContain('Secret Note')
  })

  it('keeps computer_run stopped_early on unverifiable with errorCode, partial outcomes, or unexpected suspected_noop failure categories', async () => {
    const runOutcomeCase = async (outcome: ComputerActionOutcome) => {
      const manager = new ComputerManager(
        makeFakeAdapter({
          clickElement: async (): Promise<ComputerActionOutcome> => outcome,
        }),
      )
      await manager.openWindow({
        turnId: 't-strict-runner',
        expectedWindow: sampleWindow(),
        visionConfirmed: false,
      })
      const provider = scriptedProvider([
        () => [
          { type: 'tool-call', id: 's1', name: 'computer_act', args: { action: 'click', ref: 'c1' } },
          { type: 'done', finishReason: 'tool_calls' },
        ],
        () => [
          { type: 'text', delta: 'STATUS: COMPLETED\nDone.' },
          { type: 'done', finishReason: 'stop' },
        ],
      ])
      return executeComputerRun({
        manager,
        provider,
        model: 'fake',
        visionConfirmed: false,
        cwd: process.cwd(),
        turnId: 't-strict-runner',
        goal: 'Click button',
        maxSteps: 4,
        deliveryMode: 'background',
      })
    }

    const withErrorCode = await runOutcomeCase({
      effect: 'unverifiable',
      completion: 'unknown',
      route: 'accessibility',
      summary: 'Click unknown.',
      errorCode: 'ax_timeout',
      uncertain: true,
    })
    expect(withErrorCode.isError).toBe(true)
    expect(withErrorCode.content).toContain('Status: stopped_early')

    const partialOutcome = await runOutcomeCase({
      effect: 'partial',
      completion: 'completed',
      route: 'accessibility',
      summary: 'Partial click.',
      uncertain: false,
    })
    expect(partialOutcome.isError).toBe(true)
    expect(partialOutcome.content).toContain('Status: stopped_early')

    const unexpectedNoopCategory = await runOutcomeCase({
      effect: 'suspected_noop',
      completion: 'unknown',
      route: 'accessibility',
      summary: 'Stale target.',
      failureCategory: 'stale_target',
      uncertain: true,
    })
    expect(unexpectedNoopCategory.isError).toBe(true)
    expect(unexpectedNoopCategory.content).toContain('Status: stopped_early')
  })

  it('guides client_drops_background_keys to AT-SPI button clicks and lets computer_run recover in background', async () => {
    const classified = classifyComputerFailure(
      { errorCode: 'client_drops_background_keys', summary: 'Background key refused.' },
      { appName: 'omacalc', action: 'press', deliveryMode: 'background' },
    )
    expect(classified?.category).toBe('client_drops_background_keys')
    expect(classified?.hint).toContain('clicking AT-SPI button/control refs')
    expect(classified?.hint).toContain('Stay in background')

    const calcWin = sampleWindow({ appName: 'omacalc', title: 'Calculator' })
    const manager = new ComputerManager(
      makeFakeAdapter({
        listWindows: async () => [calcWin],
        pressKey: async (): Promise<ComputerActionOutcome> => ({
          effect: 'refused',
          completion: 'not_started',
          route: 'synthetic_events',
          summary: 'Background key refused.',
          errorCode: 'client_drops_background_keys',
          error: 'background_unavailable (client_drops_background_keys): client_drops_background_keys',
          uncertain: false,
        }),
        clickElement: async (): Promise<ComputerActionOutcome> => ({
          effect: 'unverifiable',
          completion: 'unknown',
          route: 'accessibility',
          summary: 'Clicked AT-SPI button.',
          uncertain: true,
        }),
      }),
    )
    const opened = await manager.openWindow({
      turnId: 't-bg-atspi-recover',
      expectedWindow: calcWin,
      visionConfirmed: false,
    })
    expect(opened.ok).toBe(true)

    let seenSystem = ''
    const provider: Provider = {
      id: 'fake',
      stream: async function* (req): AsyncIterable<StreamEvent> {
        seenSystem = req.system ?? ''
        const turnCount = req.messages.filter((m) => m.role === 'assistant').length
        if (turnCount === 1) {
          yield { type: 'tool-call', id: 'k1', name: 'computer_act', args: { action: 'press', key: '8' } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        if (turnCount === 2) {
          const freshRef = manager.currentSnapshot('t-bg-atspi-recover')!.elementList[0]!.ref
          yield { type: 'tool-call', id: 'b1', name: 'computer_act', args: { action: 'click', ref: freshRef } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'text', delta: 'STATUS: COMPLETED\nClicked button 8 in background.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }

    const res = await executeComputerRun({
      manager,
      provider,
      model: 'fake',
      visionConfirmed: false,
      cwd: process.cwd(),
      turnId: 't-bg-atspi-recover',
      goal: 'Enter 8 on the calculator in background',
      maxSteps: 6,
      deliveryMode: 'background',
    })
    expect(seenSystem).toContain('client_drops_background_keys')
    expect(seenSystem).toContain('AT-SPI element refs')
    expect(res.isError).toBe(false)
    expect(res.content).toContain('Status: completed')
  })

  it('allows type without ref only in foreground on degraded snapshots with no editable refs', async () => {
    const chromeWin = sampleWindow({ appName: 'google-chrome', title: 'Mensagens - Google Chrome' })
    const makeDegradedState = (elements: RawWindowState['elements'], degraded = true): RawWindowState => ({
      windowId: chromeWin.windowId,
      pid: chromeWin.pid,
      appName: chromeWin.appName,
      windowTitle: chromeWin.title,
      snapshotId: 's-deg',
      degraded,
      truncated: false,
      degradedReason: degraded ? 'only root window exposed' : undefined,
      elements,
    })

    const onlyWindow: RawWindowState['elements'] = [
      { elementIndex: 0n, role: 'window', depth: 0, label: 'Mensagens - Google Chrome', enabled: true },
    ]
    const withEditable: RawWindowState['elements'] = [
      ...onlyWindow,
      { elementIndex: 1n, role: 'entry', depth: 1, label: 'Address bar', enabled: true, elementToken: 's-deg:1' },
    ]

    let currentState = makeDegradedState(onlyWindow, true)
    const typeSpy = vi.fn(async (): Promise<ComputerActionOutcome> => ({
      effect: 'unverifiable',
      completion: 'unknown',
      route: 'global_input',
      summary: 'Typed into focused field.',
      uncertain: true,
    }))
    const adapter = makeFakeAdapter({
      listWindows: async () => [chromeWin],
      getWindowState: async () => currentState,
      typeText: typeSpy,
    })
    const manager = new ComputerManager(adapter)

    const opened = await manager.openWindow({
      turnId: 't-deg-type',
      expectedWindow: chromeWin,
      visionConfirmed: false,
    })
    expect(opened.ok).toBe(true)

    // 1. Background mode still refuses type without ref, with foreground hint.
    const bgPlan = await manager.planAction('t-deg-type', { action: 'type', text: 'Foi reenviado.' })
    expect(bgPlan.ok).toBe(false)
    if (!bgPlan.ok) {
      expect(bgPlan.error).toContain('requires a current editable element ref')
      expect(bgPlan.error).toContain('delivery_mode: "foreground"')
    }

    // 2. Foreground mode with degraded tree and zero editable refs is allowed.
    const fgPlan = await manager.planAction('t-deg-type', {
      action: 'type',
      text: 'Foi reenviado.',
      deliveryMode: 'foreground',
    })
    expect(fgPlan.ok).toBe(true)
    if (fgPlan.ok) {
      expect(fgPlan.summary).toContain('into focused field')
    }
    const fgAct = await manager.act({
      turnId: 't-deg-type',
      input: { action: 'type', text: 'Foi reenviado.', deliveryMode: 'foreground' },
      visionConfirmed: true,
    })
    expect(fgAct.ok).toBe(true)
    expect(typeSpy).toHaveBeenCalledTimes(1)
    expect(typeSpy).toHaveBeenCalledWith(
      expect.objectContaining({ windowId: chromeWin.windowId }),
      'Foi reenviado.',
      undefined,
      { deliveryMode: 'foreground' },
    )

    // 3. Degraded snapshot that still exposes an editable ref refuses type without ref.
    currentState = makeDegradedState(withEditable, true)
    await manager.snapshot({ turnId: 't-deg-type', visionConfirmed: true })
    const editablePlan = await manager.planAction('t-deg-type', {
      action: 'type',
      text: 'Foi reenviado.',
      deliveryMode: 'foreground',
    })
    expect(editablePlan.ok).toBe(false)
    if (!editablePlan.ok) {
      expect(editablePlan.error).toContain('requires a current editable element ref')
    }

    // 4. Healthy (non-degraded, non-sparse) snapshot refuses type without ref even with no editable refs.
    const healthyNonEditable: RawWindowState['elements'] = [
      ...onlyWindow,
      { elementIndex: 1n, role: 'push button', depth: 1, label: 'Send', enabled: true, actions: ['click'], elementToken: 's-deg:1' },
    ]
    currentState = makeDegradedState(healthyNonEditable, false)
    const healthyObs = await manager.snapshot({ turnId: 't-deg-type', visionConfirmed: true })
    expect(healthyObs.ok && healthyObs.observation.snapshot.degraded).toBe(false)
    const healthyPlan = await manager.planAction('t-deg-type', {
      action: 'type',
      text: 'Foi reenviado.',
      deliveryMode: 'foreground',
    })
    expect(healthyPlan.ok).toBe(false)
  })

  it('uses clipboard paste fallback for non-ASCII foreground type without ref on degraded windows and skips background fallback on seat guard refusal', async () => {
    const chromeWin = sampleWindow({ appName: 'google-chrome', title: 'Mensagens - Google Chrome' })
    let clipboard = 'keep-me'
    const typeSpy = vi.fn(async (_win, _text, _sig, opts?: { deliveryMode?: string }): Promise<ComputerActionOutcome> => {
      if (opts?.deliveryMode === 'foreground') {
        return {
          effect: 'refused',
          completion: 'not_started',
          route: 'global_input',
          summary: 'Foreground typing refused.',
          errorCode: 'unsupported_layout',
          error: 'unsupported_layout',
          uncertain: false,
        }
      }
      throw new Error('background type must not run')
    })
    const pressSpy = vi.fn(async (): Promise<ComputerActionOutcome> => ({
      effect: 'confirmed',
      completion: 'completed',
      route: 'global_input',
      summary: 'Pasted via Ctrl+V.',
      uncertain: false,
    }))
    const adapter = makeFakeAdapter({
      listWindows: async () => [chromeWin],
      getWindowState: async () => ({
        windowId: chromeWin.windowId,
        pid: chromeWin.pid,
        appName: chromeWin.appName,
        windowTitle: chromeWin.title,
        snapshotId: 's-deg-uni',
        degraded: true,
        truncated: false,
        elements: [{ elementIndex: 0n, role: 'window', depth: 0, label: chromeWin.title, enabled: true }],
      }),
      typeText: typeSpy,
      pressKey: pressSpy,
    })
    adapter.clipboardReadText = async () => ({ ok: true, text: clipboard })
    adapter.clipboardWriteText = async (next) => {
      clipboard = next
      return { ok: true }
    }

    const manager = new ComputerManager(adapter)
    const opened = await manager.openWindow({
      turnId: 't-deg-uni',
      expectedWindow: chromeWin,
      visionConfirmed: true,
    })
    expect(opened.ok).toBe(true)

    const actRes = await manager.act({
      turnId: 't-deg-uni',
      input: { action: 'type', text: 'Olá! Foi reenviado.', deliveryMode: 'foreground' },
      visionConfirmed: true,
    })
    expect(actRes.ok).toBe(true)
    if (actRes.ok) {
      expect(actRes.result.outcome.effect).toBe('confirmed')
      expect(actRes.result.outcome.summary).toContain('clipboard paste fallback for non-ASCII text')
    }
    expect(clipboard).toBe('keep-me')
    expect(pressSpy).toHaveBeenCalledWith(expect.anything(), 'v', ['ctrl'], undefined, { deliveryMode: 'foreground' })

    // Seat guard refusal on ref-less type never falls back to background.
    typeSpy.mockClear()
    typeSpy.mockResolvedValueOnce({
      effect: 'refused',
      completion: 'not_started',
      route: 'global_input',
      summary: 'Seat guard refused.',
      errorCode: 'foreground_primary_binding',
      error: 'foreground_primary_binding',
      uncertain: false,
    })
    const seatRes = await manager.act({
      turnId: 't-deg-uni',
      input: { action: 'type', text: 'plain', deliveryMode: 'foreground' },
      visionConfirmed: true,
    })
    expect(seatRes.ok).toBe(true)
    expect(typeSpy).toHaveBeenCalledTimes(1)
    if (seatRes.ok) {
      expect(seatRes.result.outcome.effect).toBe('refused')
    }
  })

  it('forbids bypassing computer_act with shell wtype/ydotool and documents degraded foreground typing', () => {
    const manager = new ComputerManager(makeFakeAdapter())
    const prompt = buildSystemPrompt({
      base: 'Base',
      cwd: process.cwd(),
      provider: 'test',
      model: 'test-model',
      tools: createComputerTools(manager).map((t) => ({ name: t.name, description: t.description, parameters: {} })),
      memories: [],
      computer: manager.facts(),
    })
    expect(prompt).toContain('Do not fall back to `shell_command`, Hyprland, `wtype`, or `ydotool`')
    expect(prompt).toContain('`computer_open` binds a `windowId` or launches an `app`')
    expect(prompt).toContain('launch desktop apps')
    expect(prompt).toContain('degraded with no editable `ref`s')
  })

  it('clears snapshotFailed after a subsequent successful computer_act returns a fresh capture', async () => {
    let snapCalls = 0
    const adapter = makeFakeAdapter({
      getWindowState: async (win, opts) => {
        snapCalls += 1
        if (snapCalls === 2) throw new Error('temporary snapshot timeout')
        return {
          snapshotId: `s-b1-${snapCalls}`,
          pid: win.pid,
          windowId: win.windowId,
          appName: win.appName,
          windowTitle: win.title,
          elements: [
            {
              elementIndex: 0n,
              role: 'button',
              depth: 1,
              elementToken: `tok-b1-${snapCalls}`,
              label: 'Seven',
              enabled: true,
              actions: ['click'],
              frame: { x: 10, y: 20, width: 40, height: 30 },
            },
          ],
          degraded: false,
          truncated: false,
          ...(opts.includeScreenshot
            ? { screenshot: { mimeType: 'image/png', data: FAKE_PNG_B64, width: 400, height: 500, frameValid: true } }
            : {}),
        }
      },
    })
    const manager = new ComputerManager(adapter)
    const opened = await manager.openWindow({ turnId: 't-b1', expectedWindow: sampleWindow(), visionConfirmed: true })
    expect(opened.ok).toBe(true)

    const provider = scriptedProvider([
      () => [
        { type: 'tool-call', id: 'tc-snap-fail', name: 'computer_snapshot', args: {} },
        { type: 'done', finishReason: 'tool_calls' },
      ],
      () => [
        { type: 'tool-call', id: 'tc-act-ok', name: 'computer_act', args: { action: 'click', ref: manager.currentSnapshot('t-b1')!.elementList.find((e) => e.label === 'Seven')!.ref } },
        { type: 'done', finishReason: 'tool_calls' },
      ],
      () => [
        { type: 'text', delta: 'Clicked Seven and verified.\nSTATUS: COMPLETED' },
        { type: 'done', finishReason: 'stop' },
      ],
    ])

    const result = await executeComputerRun({
      manager,
      provider,
      model: 'test-model',
      visionConfirmed: true,
      cwd: process.cwd(),
      turnId: 't-b1',
      goal: 'Click Seven after recovering from snapshot failure',
      maxSteps: 5,
      deliveryMode: 'background',
    })
    expect(result.isError).toBe(false)
    expect(result.content).toContain('Status: completed')
  })

  it('allows recovery after a multi-step batch whose first step was refused before dispatch', async () => {
    const clickElement = vi
      .fn<NonNullable<ComputerDriverAdapter['clickElement']>>()
      .mockResolvedValueOnce({
        effect: 'refused',
        completion: 'not_started',
        route: 'accessibility',
        summary: 'Pre-dispatch refusal.',
        errorCode: 'stale_token',
        uncertain: false,
      })
      .mockResolvedValueOnce({
        effect: 'confirmed',
        completion: 'completed',
        route: 'accessibility',
        summary: 'Clicked Seven.',
        uncertain: false,
      })
    const adapter = makeFakeAdapter({ clickElement })
    const manager = new ComputerManager(adapter)
    expect((await manager.openWindow({ turnId: 't-b2', expectedWindow: sampleWindow(), visionConfirmed: true })).ok).toBe(true)
    const ref = manager.currentSnapshot('t-b2')!.elementList.find((e) => e.label === 'Seven')!.ref

    const provider = scriptedProvider([
      () => [
        {
          type: 'tool-call',
          id: 'tc-batch-refused',
          name: 'computer_act',
          args: {
            steps: [
              { action: 'click', ref },
              { action: 'press', key: 'Return' },
            ],
          },
        },
        { type: 'done', finishReason: 'tool_calls' },
      ],
      () => [
        {
          type: 'tool-call',
          id: 'tc-act-retry',
          name: 'computer_act',
          args: { action: 'click', ref: manager.currentSnapshot('t-b2')!.elementList.find((e) => e.label === 'Seven')!.ref },
        },
        { type: 'done', finishReason: 'tool_calls' },
      ],
      () => [
        { type: 'text', delta: 'Recovered and clicked.\nSTATUS: COMPLETED' },
        { type: 'done', finishReason: 'stop' },
      ],
    ])

    const result = await executeComputerRun({
      manager,
      provider,
      model: 'test-model',
      visionConfirmed: true,
      cwd: process.cwd(),
      turnId: 't-b2',
      goal: 'Recover from pre-dispatch refusal',
      maxSteps: 5,
      deliveryMode: 'background',
    })
    expect(clickElement).toHaveBeenCalledTimes(2)
    expect(result.isError).toBe(false)
    expect(result.content).toContain('Status: completed')
  })

  it('allows completion when a batch has confirmed earlier steps and a clean unverifiable last step', async () => {
    const adapter = makeFakeAdapter({
      clickElement: async () => ({
        effect: 'confirmed',
        completion: 'completed',
        route: 'accessibility',
        summary: 'Clicked Seven.',
        uncertain: false,
      }),
      pressKey: async () => ({
        effect: 'unverifiable',
        completion: 'unknown',
        route: 'hyprland_send_shortcut',
        summary: 'Shortcut sent via Hyprland.',
        uncertain: true,
      }),
    })
    const manager = new ComputerManager(adapter)
    expect((await manager.openWindow({ turnId: 't-b3', expectedWindow: sampleWindow(), visionConfirmed: true })).ok).toBe(true)
    const ref = manager.currentSnapshot('t-b3')!.elementList.find((e) => e.label === 'Seven')!.ref

    const provider = scriptedProvider([
      () => [
        {
          type: 'tool-call',
          id: 'tc-b3-batch',
          name: 'computer_act',
          args: {
            steps: [
              { action: 'click', ref },
              { action: 'press', key: 'Return' },
            ],
          },
        },
        { type: 'done', finishReason: 'tool_calls' },
      ],
      () => [
        { type: 'tool-call', id: 'tc-b3-snap', name: 'computer_snapshot', args: {} },
        { type: 'done', finishReason: 'tool_calls' },
      ],
      () => [
        { type: 'text', delta: 'Observed expected result after shortcut.\nSTATUS: COMPLETED' },
        { type: 'done', finishReason: 'stop' },
      ],
    ])

    const result = await executeComputerRun({
      manager,
      provider,
      model: 'test-model',
      visionConfirmed: true,
      cwd: process.cwd(),
      turnId: 't-b3',
      goal: 'Click and press Return then verify',
      maxSteps: 5,
      deliveryMode: 'background',
    })
    expect(result.isError).toBe(false)
    expect(result.content).toContain('Status: completed')
  })

  it('preserves uncertain delivery and failed verification diagnostics across later snapshots and budget exhaustion', async () => {
    const adapter = makeFakeAdapter({
      clickElement: async () => ({
        effect: 'unverifiable',
        completion: 'unknown',
        route: 'accessibility',
        summary: 'Uncertain click failure.',
        error: 'ipc disconnect',
        uncertain: true,
      }),
    })
    adapter.verifyState = vi.fn(async () => ({
      status: 'unsatisfied' as const,
      stable: true,
      elapsedMs: 120,
      samples: 2,
      details: ['unsatisfied: label mismatch'],
    }))
    const manager = new ComputerManager(adapter)
    expect((await manager.openWindow({ turnId: 't-b4', expectedWindow: sampleWindow(), visionConfirmed: true })).ok).toBe(true)
    const ref = manager.currentSnapshot('t-b4')!.elementList.find((e) => e.label === 'Seven')!.ref

    // Run until maxSteps is reached with an uncertain click and a subsequent snapshot + blocked retry.
    const provider = scriptedProvider([
      () => [
        {
          type: 'tool-call',
          id: 'tc-b4-act',
          name: 'computer_act',
          args: { action: 'click', ref, verify: { role: 'button', label_contains: 'Result' } },
        },
        { type: 'done', finishReason: 'tool_calls' },
      ],
      () => [
        { type: 'tool-call', id: 'tc-b4-snap', name: 'computer_snapshot', args: {} },
        { type: 'done', finishReason: 'tool_calls' },
      ],
      () => [
        { type: 'tool-call', id: 'tc-b4-blocked', name: 'computer_act', args: { action: 'click', ref } },
        { type: 'done', finishReason: 'tool_calls' },
      ],
    ])

    const budgetRes = await executeComputerRun({
      manager,
      provider,
      model: 'test-model',
      visionConfirmed: true,
      cwd: process.cwd(),
      turnId: 't-b4',
      goal: 'Click with verification and hit budget',
      maxSteps: 3,
      deliveryMode: 'background',
    })
    expect(budgetRes.isError).toBe(true)
    expect(budgetRes.content).toContain('budget_exhausted (3 round limit reached; action refused or uncertain delivery; action verification failed)')

    // Also verify failed verification alone is preserved even when the model later takes a snapshot and hits maxSteps.
    const verifyFailAdapter = makeFakeAdapter()
    verifyFailAdapter.verifyState = vi.fn(async () => ({
      status: 'unsatisfied' as const,
      stable: true,
      elapsedMs: 120,
      samples: 2,
      details: ['unsatisfied: expected text absent'],
    }))
    const verifyManager = new ComputerManager(verifyFailAdapter)
    expect((await verifyManager.openWindow({ turnId: 't-b5', expectedWindow: sampleWindow(), visionConfirmed: true })).ok).toBe(true)
    const verifyRef = verifyManager.currentSnapshot('t-b5')!.elementList.find((e) => e.label === 'Seven')!.ref

    const verifyProvider = scriptedProvider([
      () => [
        {
          type: 'tool-call',
          id: 'tc-b5-act',
          name: 'computer_act',
          args: { action: 'click', ref: verifyRef, verify: { role: 'text', label_contains: 'Done' } },
        },
        { type: 'done', finishReason: 'tool_calls' },
      ],
      () => [
        { type: 'tool-call', id: 'tc-b5-snap', name: 'computer_snapshot', args: {} },
        { type: 'done', finishReason: 'tool_calls' },
      ],
    ])
    const verifyBudgetRes = await executeComputerRun({
      manager: verifyManager,
      provider: verifyProvider,
      model: 'test-model',
      visionConfirmed: true,
      cwd: process.cwd(),
      turnId: 't-b5',
      goal: 'Preserve verification failure across maxSteps',
      maxSteps: 2,
      deliveryMode: 'background',
    })
    expect(verifyBudgetRes.isError).toBe(true)
    expect(verifyBudgetRes.content).toContain('budget_exhausted (2 round limit reached; action verification failed)')
  })

  it('reports stopped_early for repeated no-progress actions instead of budget_exhausted', async () => {
    let snapCount = 0
    const adapter = makeFakeAdapter({
      getWindowState: async (win) => {
        snapCount += 1
        if (snapCount > 1) throw new Error('repeated snapshot failure')
        return {
          snapshotId: 's-static',
          pid: win.pid,
          windowId: win.windowId,
          appName: win.appName,
          windowTitle: win.title,
          elements: [
            {
              elementIndex: 0n,
              role: 'button',
              depth: 1,
              elementToken: 'tok-static',
              label: 'Seven',
              enabled: true,
              actions: ['click'],
            },
          ],
          degraded: false,
          truncated: false,
        }
      },
    })
    const manager = new ComputerManager(adapter)
    expect((await manager.openWindow({ turnId: 't-b6', expectedWindow: sampleWindow(), visionConfirmed: false })).ok).toBe(true)

    const repeatedSteps = Array.from({ length: 8 }, (_, idx) => () => [
      { type: 'tool-call' as const, id: `tc-rep-${idx}`, name: 'computer_snapshot', args: { query: 'Seven' } },
      { type: 'done' as const, finishReason: 'tool_calls' as const },
    ])
    const result = await executeComputerRun({
      manager,
      provider: scriptedProvider(repeatedSteps),
      model: 'test-model',
      visionConfirmed: false,
      cwd: process.cwd(),
      turnId: 't-b6',
      goal: 'Trigger stalled repetition detection',
      maxSteps: 10,
      deliveryMode: 'background',
    })
    expect(result.isError).toBe(true)
    expect(result.content).toContain('stopped_early (repeated actions made no progress')
    expect(result.content).not.toContain('budget_exhausted')
  })

  it('parses formatted STATUS lines across LF/CRLF and rejects conflicting or missing status declarations', async () => {
    const cases: Array<{ text: string; expectedStatus: string; isError: boolean }> = [
      { text: 'All good.\nSTATUS: COMPLETED.', expectedStatus: 'Status: completed', isError: false },
      { text: 'Halfway.\r\nSTATUS: PARTIAL.', expectedStatus: 'Status: partial (goal not yet finished)', isError: false },
      { text: 'Cannot proceed.\r\nSTATUS: BLOCKED.', expectedStatus: 'Status: blocked', isError: true },
      { text: 'Done.\n**STATUS: COMPLETED.**', expectedStatus: 'Status: completed', isError: false },
      { text: 'In progress.\n**STATUS:** PARTIAL', expectedStatus: 'Status: partial (goal not yet finished)', isError: false },
      { text: 'Done.\n- STATUS: COMPLETED.', expectedStatus: 'Status: completed', isError: false },
      { text: 'Done.\n`STATUS: COMPLETED`', expectedStatus: 'Status: completed', isError: false },
      {
        text: 'Middle note.\nSTATUS: PARTIAL\nMore text.\nSTATUS: COMPLETED',
        expectedStatus: 'Status: stopped_early (missing or invalid completion status)',
        isError: true,
      },
      {
        text: 'Everything appears done without a status line.',
        expectedStatus: 'Status: stopped_early (missing or invalid completion status)',
        isError: true,
      },
    ]

    for (let i = 0; i < cases.length; i += 1) {
      const c = cases[i]!
      const manager = new ComputerManager(makeFakeAdapter())
      const turnId = `t-c-${i}`
      expect((await manager.openWindow({ turnId, expectedWindow: sampleWindow(), visionConfirmed: false })).ok).toBe(true)
      const res = await executeComputerRun({
        manager,
        provider: scriptedProvider([
          () => [
            { type: 'text', delta: c.text },
            { type: 'done', finishReason: 'stop' },
          ],
        ]),
        model: 'test-model',
        visionConfirmed: false,
        cwd: process.cwd(),
        turnId,
        goal: `Status parse case ${i}`,
        maxSteps: 3,
        deliveryMode: 'background',
      })
      expect(res.content).toContain(c.expectedStatus)
      expect(res.isError).toBe(c.isError)
    }
  })

  it('applies authorized foreground delivery_mode before planAction inside computer_run and refuses foreground when authorized for background', async () => {
    const noBgPointerStatus = readyStatus({
      inputModes: {
        accessibility: true,
        windowScopedPointer: false,
        xsendEvent: false,
        hyprlandPlugin: false,
      },
    })
    const clickCoordsSpy = vi.fn<ComputerDriverAdapter['clickCoordinates']>(async () => ({
      effect: 'confirmed',
      completion: 'completed',
      route: 'global_input',
      summary: 'Clicked foreground coords.',
      uncertain: false,
    }))
    const scrollSpy = vi.fn<ComputerDriverAdapter['scroll']>(async () => ({
      effect: 'confirmed',
      completion: 'completed',
      route: 'global_input',
      summary: 'Scrolled foreground coords.',
      uncertain: false,
    }))
    const typeSpy = vi.fn<ComputerDriverAdapter['typeText']>(async () => ({
      effect: 'confirmed',
      completion: 'completed',
      route: 'global_input',
      summary: 'Typed foreground text.',
      uncertain: false,
    }))
    const pressSpy = vi.fn<ComputerDriverAdapter['pressKey']>(async () => ({
      effect: 'confirmed',
      completion: 'completed',
      route: 'global_input',
      summary: 'Pressed key.',
      uncertain: false,
    }))

    const degradedWin = sampleWindow({ appName: 'google-chrome', title: 'Form - Google Chrome' })
    const adapter = makeFakeAdapter({
      status: noBgPointerStatus,
      listWindows: async () => [degradedWin],
      getWindowState: async (win, opts) => ({
        snapshotId: 's-d-fg',
        pid: win.pid,
        windowId: win.windowId,
        appName: win.appName,
        windowTitle: win.title,
        degraded: true,
        truncated: false,
        elements: [{ elementIndex: 0n, role: 'window', depth: 0, label: win.title, enabled: true }],
        ...(opts.includeScreenshot
          ? { screenshot: { mimeType: 'image/png', data: FAKE_PNG_B64, width: 400, height: 500, frameValid: true } }
          : {}),
      }),
      clickCoordinates: clickCoordsSpy,
      scroll: scrollSpy,
      typeText: typeSpy,
      pressKey: pressSpy,
    })
    adapter.zoomRegion = vi.fn(async (_win, region) => ({
      ok: true as const,
      mimeType: 'image/png' as const,
      data: FAKE_PNG_B64,
      width: 200,
      height: 200,
      region,
    }))

    const manager = new ComputerManager(adapter)
    expect((await manager.openWindow({ turnId: 't-d-fg', expectedWindow: degradedWin, visionConfirmed: true })).ok).toBe(true)
    const captureId = manager.currentSnapshot('t-d-fg')!.captureId

    const fgRes = await executeComputerRun({
      manager,
      provider: scriptedProvider([
        // Coordinate click with omitted delivery_mode -> foreground
        () => [
          { type: 'tool-call', id: 'tc-d-click', name: 'computer_act', args: { action: 'click', x: 50, y: 60, capture_id: captureId } },
          { type: 'done', finishReason: 'tool_calls' },
        ],
        // Scroll with coords and omitted delivery_mode -> foreground
        (req) => {
          const cid = req.messages.map((m) => JSON.stringify(m)).join('\n').match(/capture_id:\s*([a-z0-9_-]+)/i)?.[1] ?? captureId
          return [
            { type: 'tool-call', id: 'tc-d-scroll', name: 'computer_act', args: { action: 'scroll', x: 50, y: 60, direction: 'down', capture_id: cid } },
            { type: 'done', finishReason: 'tool_calls' },
          ]
        },
        // Zoom then click from_zoom with omitted delivery_mode -> foreground
        () => [
          { type: 'tool-call', id: 'tc-d-zoom', name: 'computer_snapshot', args: { zoom: { x1: 20, y1: 30, x2: 120, y2: 130 } } },
          { type: 'done', finishReason: 'tool_calls' },
        ],
        () => [
          { type: 'tool-call', id: 'tc-d-zclick', name: 'computer_act', args: { action: 'click', x: 40, y: 40, from_zoom: true } },
          { type: 'done', finishReason: 'tool_calls' },
        ],
        // Degraded ref-less type with omitted delivery_mode -> foreground
        () => [
          { type: 'tool-call', id: 'tc-d-type', name: 'computer_act', args: { action: 'type', text: 'hello' } },
          { type: 'done', finishReason: 'tool_calls' },
        ],
        // Batch with omitted delivery_mode -> foreground
        () => [
          { type: 'tool-call', id: 'tc-d-batch', name: 'computer_act', args: { steps: [{ action: 'type', text: 'hi' }, { action: 'press', key: 'Return' }] } },
          { type: 'done', finishReason: 'tool_calls' },
        ],
        () => [
          { type: 'text', delta: 'Foreground steps done.\nSTATUS: COMPLETED' },
          { type: 'done', finishReason: 'stop' },
        ],
      ]),
      model: 'test-model',
      visionConfirmed: true,
      cwd: process.cwd(),
      turnId: 't-d-fg',
      goal: 'Execute foreground steps with omitted delivery_mode',
      maxSteps: 8,
      deliveryMode: 'foreground',
    })
    expect(fgRes.isError).toBe(false)
    expect(fgRes.content).toContain('Status: completed')
    expect(clickCoordsSpy).toHaveBeenCalledTimes(2)
    expect(clickCoordsSpy).toHaveBeenCalledWith(expect.anything(), 50, 60, expect.any(String), expect.objectContaining({ deliveryMode: 'foreground' }), expect.anything())
    expect(clickCoordsSpy).toHaveBeenCalledWith(expect.anything(), 40, 40, expect.any(String), expect.objectContaining({ deliveryMode: 'foreground', fromZoom: true }), expect.anything())
    expect(scrollSpy).toHaveBeenCalledWith(expect.anything(), 50, 60, 'down', expect.any(Number), expect.anything(), expect.objectContaining({ deliveryMode: 'foreground' }))
    expect(typeSpy).toHaveBeenCalledWith(expect.anything(), 'hello', expect.anything(), { deliveryMode: 'foreground' })
    expect(pressSpy).toHaveBeenCalledWith(expect.anything(), 'Return', undefined, expect.anything(), { deliveryMode: 'foreground' })

    // Explicit top-level delivery_mode: 'background' on a batch stays 'background' even inside a foreground run.
    typeSpy.mockClear()
    const batchBgRes = await executeComputerRun({
      manager,
      provider: scriptedProvider([
        () => [
          {
            type: 'tool-call',
            id: 'tc-d-bg-batch',
            name: 'computer_act',
            args: { delivery_mode: 'background', steps: [{ action: 'press', key: 'Return' }] },
          },
          { type: 'done', finishReason: 'tool_calls' },
        ],
        () => [
          { type: 'text', delta: 'Batch stayed background.\nSTATUS: COMPLETED' },
          { type: 'done', finishReason: 'stop' },
        ],
      ]),
      model: 'test-model',
      visionConfirmed: true,
      cwd: process.cwd(),
      turnId: 't-d-fg',
      goal: 'Ensure explicit background batch stays background',
      maxSteps: 3,
      deliveryMode: 'foreground',
    })
    expect(batchBgRes.isError).toBe(false)
    expect(pressSpy).toHaveBeenLastCalledWith(expect.anything(), 'Return', undefined, expect.anything(), { deliveryMode: 'background' })

    // When authorized for background, omitted stays background and explicit foreground is refused.
    const bgAdapter = makeFakeAdapter({ pressKey: pressSpy })
    const bgManager = new ComputerManager(bgAdapter)
    expect((await bgManager.openWindow({ turnId: 't-d-bg', expectedWindow: sampleWindow(), visionConfirmed: false })).ok).toBe(true)
    pressSpy.mockClear()
    const bgRefused = await executeComputerRun({
      manager: bgManager,
      provider: scriptedProvider([
        () => [
          { type: 'tool-call', id: 'tc-d-bg-omitted', name: 'computer_act', args: { action: 'press', key: 'Return' } },
          { type: 'done', finishReason: 'tool_calls' },
        ],
        () => [
          { type: 'tool-call', id: 'tc-d-bg-fg', name: 'computer_act', args: { action: 'press', key: 'Return', delivery_mode: 'foreground' } },
          { type: 'done', finishReason: 'tool_calls' },
        ],
        () => [
          { type: 'text', delta: 'Done.\nSTATUS: COMPLETED' },
          { type: 'done', finishReason: 'stop' },
        ],
      ]),
      model: 'test-model',
      visionConfirmed: false,
      cwd: process.cwd(),
      turnId: 't-d-bg',
      goal: 'Background mode refuses explicit foreground',
      maxSteps: 4,
      deliveryMode: 'background',
    })
    expect(pressSpy).toHaveBeenCalledTimes(1)
    expect(pressSpy).toHaveBeenCalledWith(expect.anything(), 'Return', undefined, expect.anything(), { deliveryMode: 'background' })
    expect(bgRefused.isError).toBe(true)
    expect(bgRefused.content).toContain('action refused or uncertain delivery')
  })

  it('aborts cleanly across await boundaries during planAction, stale-token recovery, focus-and-type, and clipboard paste', async () => {
    // 1. Abort while probe awaits inside validateBackgroundPointerRoute during planAction.
    const clickCoordsSpy = vi.fn<ComputerDriverAdapter['clickCoordinates']>()
    const ac1 = new AbortController()
    const probeStatus = readyStatus({
      inputModes: { accessibility: true, windowScopedPointer: false, xsendEvent: false, hyprlandPlugin: false },
    })
    let probeCalls = 0
    const adapter1 = makeFakeAdapter({
      status: probeStatus,
      probe: async () => {
        probeCalls += 1
        if (probeCalls >= 2) ac1.abort()
        return probeStatus
      },
      clickCoordinates: clickCoordsSpy,
    })
    const m1 = new ComputerManager(adapter1)
    expect((await m1.openWindow({ turnId: 't-e1', expectedWindow: sampleWindow(), visionConfirmed: true })).ok).toBe(true)
    const cid1 = m1.currentSnapshot('t-e1')!.captureId
    const res1 = await m1.act({
      turnId: 't-e1',
      input: { action: 'click', x: 10, y: 20, captureId: cid1, deliveryMode: 'background' },
      visionConfirmed: true,
      signal: ac1.signal,
    })
    expect(res1.ok).toBe(false)
    expect(clickCoordsSpy).not.toHaveBeenCalled()

    // 2. Abort during getWindowState inside tryRecoverStaleToken prevents redispatching setElementValue.
    const ac2 = new AbortController()
    let getStateCalls = 0
    const setValueSpy = vi
      .fn<NonNullable<ComputerDriverAdapter['setElementValue']>>()
      .mockResolvedValueOnce({
        effect: 'refused',
        completion: 'not_started',
        route: 'accessibility',
        summary: 'Stale token.',
        errorCode: 'stale_token',
        uncertain: false,
      })
    const adapter2 = makeFakeAdapter({
      setElementValue: setValueSpy,
      getWindowState: async (win) => {
        getStateCalls += 1
        if (getStateCalls === 2) ac2.abort()
        return {
          snapshotId: `s-e2-${getStateCalls}`,
          pid: win.pid,
          windowId: win.windowId,
          appName: win.appName,
          windowTitle: win.title,
          elements: [
            { elementIndex: 0n, role: 'text box', depth: 1, elementToken: `tok-e2-${getStateCalls}`, label: 'Expression', enabled: true },
          ],
          degraded: false,
          truncated: false,
        }
      },
    })
    const m2 = new ComputerManager(adapter2)
    expect((await m2.openWindow({ turnId: 't-e2', expectedWindow: sampleWindow(), visionConfirmed: false })).ok).toBe(true)
    const ref2 = m2.currentSnapshot('t-e2')!.elementList[0]!.ref
    await m2.act({
      turnId: 't-e2',
      input: { action: 'type', ref: ref2, text: '123', deliveryMode: 'background' },
      visionConfirmed: false,
      signal: ac2.signal,
    })
    expect(setValueSpy).toHaveBeenCalledTimes(1)

    // 3. Abort after clickElement in focusAndTypeForeground prevents calling typeText.
    const ac3 = new AbortController()
    const typeSpy3 = vi.fn<ComputerDriverAdapter['typeText']>()
    const adapter3 = makeFakeAdapter({
      clickElement: async () => {
        ac3.abort()
        return { effect: 'confirmed', completion: 'completed', route: 'accessibility', summary: 'Focused.', uncertain: false }
      },
      typeText: typeSpy3,
    })
    const m3 = new ComputerManager(adapter3)
    expect((await m3.openWindow({ turnId: 't-e3', expectedWindow: sampleWindow(), visionConfirmed: false })).ok).toBe(true)
    const ref3 = m3.currentSnapshot('t-e3')!.elementList.find((e) => e.label === 'Expression')!.ref
    await m3.act({
      turnId: 't-e3',
      input: { action: 'type', ref: ref3, text: 'abc', deliveryMode: 'foreground' },
      visionConfirmed: false,
      signal: ac3.signal,
    })
    expect(typeSpy3).not.toHaveBeenCalled()

    // 4. Abort after clipboardReadText prevents clipboardWriteText; abort mid-paste restores prior clipboard text.
    const chromeWin = sampleWindow({ appName: 'google-chrome', title: 'Chat - Google Chrome' })
    const ac4a = new AbortController()
    const writeClip4a = vi.fn(async () => ({ ok: true as const }))
    const adapter4a = makeFakeAdapter({
      listWindows: async () => [chromeWin],
      getWindowState: async () => ({
        snapshotId: 's-e4a',
        pid: chromeWin.pid,
        windowId: chromeWin.windowId,
        appName: chromeWin.appName,
        windowTitle: chromeWin.title,
        degraded: true,
        truncated: false,
        elements: [{ elementIndex: 0n, role: 'window', depth: 0, label: chromeWin.title, enabled: true }],
      }),
      typeText: async () => ({
        effect: 'refused',
        completion: 'not_started',
        route: 'global_input',
        summary: 'Refused unicode.',
        errorCode: 'unsupported_layout',
        uncertain: false,
      }),
    })
    adapter4a.clipboardReadText = async () => {
      ac4a.abort()
      return { ok: true, text: 'prior-clip' }
    }
    adapter4a.clipboardWriteText = writeClip4a
    const m4a = new ComputerManager(adapter4a)
    expect((await m4a.openWindow({ turnId: 't-e4a', expectedWindow: chromeWin, visionConfirmed: true })).ok).toBe(true)
    await m4a.act({
      turnId: 't-e4a',
      input: { action: 'type', text: 'Olá!', deliveryMode: 'foreground' },
      visionConfirmed: true,
      signal: ac4a.signal,
    })
    expect(writeClip4a).not.toHaveBeenCalled()

    // Mid-paste abort still restores prior clipboard text.
    const ac4b = new AbortController()
    let clip4b = 'original-clip'
    const adapter4b = makeFakeAdapter({
      listWindows: async () => [chromeWin],
      getWindowState: async () => ({
        snapshotId: 's-e4b',
        pid: chromeWin.pid,
        windowId: chromeWin.windowId,
        appName: chromeWin.appName,
        windowTitle: chromeWin.title,
        degraded: true,
        truncated: false,
        elements: [{ elementIndex: 0n, role: 'window', depth: 0, label: chromeWin.title, enabled: true }],
      }),
      typeText: async () => ({
        effect: 'refused',
        completion: 'not_started',
        route: 'global_input',
        summary: 'Refused unicode.',
        errorCode: 'unsupported_layout',
        uncertain: false,
      }),
      pressKey: async () => {
        ac4b.abort()
        return { effect: 'confirmed', completion: 'completed', route: 'global_input', summary: 'Pasted.', uncertain: false }
      },
    })
    adapter4b.clipboardReadText = async () => ({ ok: true, text: clip4b })
    adapter4b.clipboardWriteText = async (next) => {
      clip4b = next
      return { ok: true }
    }
    const m4b = new ComputerManager(adapter4b)
    expect((await m4b.openWindow({ turnId: 't-e4b', expectedWindow: chromeWin, visionConfirmed: true })).ok).toBe(true)
    await m4b.act({
      turnId: 't-e4b',
      input: { action: 'type', text: 'Olá!', deliveryMode: 'foreground' },
      visionConfirmed: true,
      signal: ac4b.signal,
    })
    expect(clip4b).toBe('original-clip')
  })

  it('masks synthetic sensitive values in window trees, diffs, observations, verifyState, and persisted history while keeping non-value tokens', async () => {
    const synthPass = 'SynthPass#9941'
    const synthOtp = '839201'
    const sanitized = sanitizeDesktopTreeText(
      `- password text "Password" value="${synthPass}" [actions=click,focus]\n- text box "One-time OTP code" value="${synthOtp}" [actions=click,focus]`,
    )
    expect(sanitized).not.toContain(synthPass)
    expect(sanitized).not.toContain(synthOtp)
    expect(sanitized).toContain('value=[filled]')
    expect(sanitized).toContain('[actions=click,focus]')

    const parsed = parseWindowStatePayload(
      {
        snapshotId: 's-f1',
        treeMarkdown: `- password text "Password" value="${synthPass}" [actions=click,focus]`,
        treeDiff: `+ text box "Verification OTP" value="${synthOtp}" [actions=click,focus]`,
        observations: [
          { role: 'password text', label: 'Password', value: synthPass },
          { role: 'text box', label: 'Verification OTP', value: synthOtp },
        ],
        elements: [],
      },
      [],
      sampleWindow(),
      false,
    )
    expect(parsed.treeMarkdown).not.toContain(synthPass)
    expect(parsed.treeMarkdown).toContain('[actions=click,focus]')
    expect(parsed.treeDiff).not.toContain(synthOtp)
    expect(parsed.treeDiff).toContain('[actions=click,focus]')
    expect(parsed.observationsText).not.toContain(synthPass)
    expect(parsed.observationsText).not.toContain(synthOtp)

    const adapter = makeFakeAdapter({
      getWindowState: async (win) => ({
        snapshotId: 's-f-mgr',
        pid: win.pid,
        windowId: win.windowId,
        appName: win.appName,
        windowTitle: win.title,
        treeMarkdown: `- password text "Password" value="${synthPass}" [actions=click,focus]`,
        treeDiff: `+ text box "OTP code" value="${synthOtp}" [actions=click,focus]`,
        observationsText: `password text "Password" value="${synthPass}" [actions=click,focus]`,
        elements: [],
        degraded: false,
        truncated: false,
      }),
    })
    const manager = new ComputerManager(adapter)
    const opened = await manager.openWindow({ turnId: 't-f1', expectedWindow: sampleWindow(), visionConfirmed: false })
    expect(opened.ok).toBe(true)
    const snap = manager.currentSnapshot('t-f1')!
    expect(snap.treeDiff ?? '').not.toContain(synthOtp)
    expect(snap.observationsText ?? '').not.toContain(synthPass)

    // Verify sanitizeObservedJson inside CuaDriverAdapter.verifyState masks sensitive JSON values.
    const cuaAdapter = new CuaDriverAdapter({ platform: 'linux' })
    const fakeSdk = {
      ElementSelector: { new: (x: unknown) => x },
      ElementPredicate: { new: (x: unknown) => x },
      VerifyStateInput: { new: (x: unknown) => x },
      StatePredicate: { new: (x: unknown) => x },
    }
    const fakeDriver = {
      verifyState: async () => ({
        verification: {
          status: 1,
          stable: true,
          elapsedMs: 10n,
          samples: 1n,
          predicates: [
            {
              status: 1,
              observedJson: JSON.stringify({ role: 'password text', label: 'Password', value: synthPass }),
            },
            {
              status: 1,
              observedJson: JSON.stringify({ role: 'text box', label: 'OTP Code', value: synthOtp }),
            },
          ],
        },
      }),
    }
    ;(cuaAdapter as unknown as { ensureDriver: () => Promise<unknown> }).ensureDriver = async () => ({
      sdk: fakeSdk,
      driver: fakeDriver,
    })
    const ver = await cuaAdapter.verifyState(sampleWindow(), { role: 'password text', labelContains: 'Password' })
    expect(ver.details.join('\n')).not.toContain(synthPass)
    expect(ver.details.join('\n')).not.toContain(synthOtp)
    expect(ver.details.join('\n')).toContain('[filled]')

    // Persisted messages strip sensitive computer_snapshot contents.
    const persisted = sanitizeMessagesForPersistence([
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            id: 'tr-f1',
            name: 'computer_snapshot',
            content: `Password value="${synthPass}" OTP="${synthOtp}"`,
            persistedContent: 'Snapshot captured.',
          },
        ],
      },
    ])
    expect(JSON.stringify(persisted)).not.toContain(synthPass)
    expect(JSON.stringify(persisted)).not.toContain(synthOtp)
  })

  it('marks a Linux AT-SPI root frame-only tree as degraded so foreground ref-less typing is allowed', async () => {
    const win = sampleWindow({ appName: 'electron', title: 'Degraded Electron' })
    const adapter = makeFakeAdapter({
      listWindows: async () => [win],
      getWindowState: async () => ({
        windowId: win.windowId,
        pid: win.pid,
        appName: win.appName,
        windowTitle: win.title,
        snapshotId: 's-frame-only',
        degraded: false,
        truncated: false,
        elements: [
          {
            elementIndex: 0n,
            role: 'frame',
            depth: 0,
            label: win.title,
            enabled: true,
            elementToken: 's-frame-only:0',
          },
        ],
      }),
    })
    const manager = new ComputerManager(adapter)
    const opened = await manager.openWindow({ turnId: 't-frame-only', expectedWindow: win, visionConfirmed: true })
    expect(opened.ok).toBe(true)
    if (opened.ok) {
      expect(opened.observation.snapshot.degraded).toBe(true)
    }
    const fgPlan = await manager.planAction('t-frame-only', {
      action: 'type',
      text: 'Olá',
      deliveryMode: 'foreground',
    })
    expect(fgPlan.ok).toBe(true)
  })

  it('treats an empty Wayland seat clipboard as empty text while still refusing non-text clipboard errors', async () => {
    const cuaAdapter = new CuaDriverAdapter()
    const fakeSdk = {
      ClipboardReadInput: { new: (x: unknown) => x },
    }
    let response: { isError: boolean; text?: string; structuredJson?: string } = {
      isError: true,
      text: 'Clipboard read is unavailable: The clipboard of the requested seat is empty',
    }
    ;(cuaAdapter as unknown as { ensureDriver: () => Promise<unknown> }).ensureDriver = async () => ({
      sdk: fakeSdk,
      driver: { clipboardRead: async () => response },
    })

    expect(await cuaAdapter.clipboardReadText()).toEqual({ ok: true, text: '' })

    response = {
      isError: true,
      text: 'Clipboard read is unavailable: No suitable type of content copied',
    }
    const nonText = await cuaAdapter.clipboardReadText()
    expect(nonText.ok).toBe(false)
  })

  it('skips redundant model screenshots for clean healthy AT-SPI unverifiable clicks only when the tree changed and deduplicates element actions', async () => {
    const win = sampleWindow()
    let clickCount = 0
    const adapter = makeFakeAdapter({
      listWindows: async () => [win],
      getWindowState: async (_w, opts) => ({
        snapshotId: `s-dedup-${clickCount}`,
        pid: win.pid,
        windowId: win.windowId,
        appName: win.appName,
        windowTitle: win.title,
        degraded: false,
        truncated: false,
        elements: [
          {
            elementIndex: 0n,
            role: 'push button',
            depth: 1,
            label: 'Seven',
            enabled: true,
            elementToken: `s-dedup-${clickCount}:0`,
            actions: ['Press', 'Set Focus', 'press'],
          },
          {
            elementIndex: 1n,
            role: 'label',
            depth: 1,
            label: clickCount === 1 ? 'Status: updated' : 'Status: idle',
            enabled: true,
            elementToken: `s-dedup-${clickCount}:1`,
          },
        ],
        ...(opts.includeScreenshot
          ? { screenshot: { mimeType: 'image/png', data: FAKE_PNG_B64, width: 320, height: 240, frameValid: true } }
          : {}),
      }),
      clickElement: async () => {
        clickCount += 1
        return {
          effect: 'unverifiable',
          completion: 'unknown',
          route: 'accessibility',
          summary: 'Activated Seven via AT-SPI.',
          uncertain: true,
        }
      },
    })
    const manager = new ComputerManager(adapter)
    const registry = createToolRegistry({ computer: manager })
    const openTool = registry.get('computer_open')!
    const actTool = registry.get('computer_act')!
    const ctx = {
      cwd: process.cwd(),
      turnId: 't-atspi-opt',
      computer: manager,
      computerAllowed: true,
      visionConfirmed: true,
      signal: new AbortController().signal,
    }
    const opened = await openTool.execute({ windowId: win.windowId }, ctx)
    expect(opened.content).toContain('[actions=Press,Set Focus]')
    expect(opened.content).not.toContain('Press,Set Focus,press')

    // Click 1: AT-SPI tree changed ('Status: idle' -> 'Status: updated') -> skips redundant screenshot.
    const ref1 = manager.currentSnapshot('t-atspi-opt')!.elementList[0]!.ref
    const act1 = await actTool.execute({ action: 'click', ref: ref1 }, ctx)
    expect(act1.images).toBeUndefined()
    expect(act1.previewImage?.data).toBe(FAKE_PNG_B64)

    // Click 2: AT-SPI tree changed back -> still skips unless include_screenshot: true.
    const ref2 = manager.currentSnapshot('t-atspi-opt')!.elementList[0]!.ref
    const act2 = await actTool.execute({ action: 'click', ref: ref2, include_screenshot: true }, ctx)
    expect(act2.images).toHaveLength(1)

    // Click 3: AT-SPI tree did NOT change (visual-only app display) -> keeps screenshot so model can verify visually.
    const ref3 = manager.currentSnapshot('t-atspi-opt')!.elementList[0]!.ref
    const act3 = await actTool.execute({ action: 'click', ref: ref3 }, ctx)
    expect(act3.images).toHaveLength(1)
  })

  it('refreshes unavailable desktop status before the first interactive prompt', async () => {
    let probeCount = 0
    const adapter = makeFakeAdapter({
      probe: async () => {
        probeCount += 1
        if (probeCount === 1) {
          return {
            available: false,
            platform: 'linux',
            sdkVersion: null,
            displayServer: 'none',
            waylandEnabled: false,
            atspiAvailable: false,
            screenCaptureAvailable: false,
            inputModes: { accessibility: false, windowScopedPointer: false, xsendEvent: false, hyprlandPlugin: false },
            limitations: ['No active desktop display found (WAYLAND_DISPLAY and DISPLAY are both unset).'],
            reason: 'No active desktop display found (WAYLAND_DISPLAY and DISPLAY are both unset).',
            summary: 'Unavailable (no display server)',
          }
        }
        return readyStatus()
      },
    })
    const manager = new ComputerManager(adapter)
    // Simulate startup probe failing before the graphical session exported WAYLAND_DISPLAY.
    const startupStatus = await manager.probe()
    expect(startupStatus.available).toBe(false)

    const registry = createToolRegistry({ computer: manager })
    let seenSystemDynamic = ''
    let seenSystemStatic = ''
    let seenTools: string[] = []
    const provider = scriptedProvider([
      (req) => {
        seenSystemDynamic = req.systemDynamic ?? ''
        seenSystemStatic = req.system ?? ''
        seenTools = (req.tools ?? []).map((t) => t.name)
        return [
          { type: 'text', delta: 'Ready to open it.' },
          { type: 'done', finishReason: 'stop' },
        ]
      },
    ])

    const runtime = new AgentRuntime({
      provider,
      model: 'test-model',
      system: 'Base',
      registry,
      computer: manager,
      store: new MemorySessionStore(),
      permissionPolicy: new DefaultPermissionPolicy({ mode: 'yolo' }),
      memory: {
        recall: async () => [],
        remember: async () => ({ processed: 0, duplicates: 0 }),
        list: async () => [],
        update: async () => ({ ok: true }),
        forget: async () => false,
      } as never,
      cwd: process.cwd(),
    })

    const session = await runtime.newSession({ gateway: 'web', chatId: 'desktop-startup' })
    for await (const _ev of session.send('open t3', { ask: async () => ({ allowed: true }) })) {
      // drain turn
    }

    expect(probeCount).toBe(2)
    expect(seenTools).toContain('computer_list')
    expect(seenTools).toContain('computer_open')
    expect(seenSystemDynamic).toContain('Computer Use right now: Ready')
    expect(seenSystemDynamic).not.toContain('Unavailable (no display server)')
    expect(seenSystemStatic).toContain('try `computer_list` or `computer_open`')
  })

  it('opens a quoted Linux desktop executable by name or path through the driver', async () => {
    const executable = '/opt/T3 Code/T3-Code.AppImage'
    const command = '"other app" --profile "Default User"'
    const driver = {
      listApps: async () => ({
        apps: [
          { name: 'T3 Code', launchPath: `"${executable}"` },
          { name: 'Other', launchPath: command },
          { name: 'Files', launchPath: '"/opt/File Manager" %U' },
        ],
      }),
      callTool: vi.fn(async () => ({ isError: false, text: 'Launched.', structuredJson: '{"pid":4162}' })),
    }
    const adapter = new CuaDriverAdapter({ platform: 'linux' })
    Object.assign(adapter, { driver, sdk: { ListAppsInput: { new: () => ({}) } } })
    const apps = await adapter.listApps()
    expect(apps.map((app) => app.launchPath)).toEqual([executable, command, '/opt/File Manager'])
    const manager = new ComputerManager(makeFakeAdapter({ apps: () => apps, windows: () => [] }))
    for (const app of ['T3 Code', executable]) {
      const target = await manager.resolveOpenTarget({ app, launch: true })
      expect(target).toEqual({ kind: 'launch', app, launchPath: executable })
      if (target.kind !== 'launch') throw new Error('Expected a launch target')
      expect(await adapter.launchApp(target)).toEqual({ ok: true, text: 'Launched.', pid: 4162 })
      expect(driver.callTool).toHaveBeenCalledWith('launch_app', JSON.stringify({ launch_path: executable }), undefined)
    }
    expect(driver.callTool).toHaveBeenCalledTimes(2)
  })
})
