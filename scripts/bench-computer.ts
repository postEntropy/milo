#!/usr/bin/env node
/**
 * Measures Computer Use reliability, latency, duplicate-action safety, and
 * stale-ref recovery across controlled adapter scenarios and live desktop GUI
 * checks (GTK3 with AT-SPI when available, or Tkinter fallback on X11/Xvfb).
 *
 *   npm run bench:computer
 *   npm run bench:computer -- --no-live
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import process from 'node:process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  classifyComputerFailure,
  ComputerManager,
  CuaDriverAdapter,
  driverErrorInfo,
  resolveElementClickPoint,
  type ComputerActionOutcome,
  type ComputerCapabilityStatus,
  type ComputerDriverAdapter,
  type DiscoveredWindow,
  type RawWindowState,
} from '../src/core/computer/index.js'

const execFileAsync = promisify(execFile)

interface BenchRow {
  scenario: string
  status: 'PASS' | 'FAIL' | 'UNSUPPORTED' | 'INCONCLUSIVE'
  ms: number
  duplicates: number
  detail: string
}

const SAMPLE_WINDOW: DiscoveredWindow = {
  windowId: '94321041156240',
  pid: 4242,
  appName: 'org.gnome.Calculator',
  title: 'Calculator',
  bounds: { x: 100, y: 100, width: 400, height: 500 },
  isOnScreen: true,
}

const READY_STATUS: ComputerCapabilityStatus = {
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
    hyprlandPlugin: true,
  },
  hyprlandPluginState: 'input_available',
  limitations: [],
  summary: 'Ready (bench)',
}

function makeControlledAdapter(overrides: Partial<ComputerDriverAdapter>): ComputerDriverAdapter {
  let seq = 0
  let saveClicks = 0
  return {
    probe: async () => READY_STATUS,
    listApps: async () => [{ pid: SAMPLE_WINDOW.pid, name: SAMPLE_WINDOW.appName, running: true, active: true }],
    listWindows: async () => [SAMPLE_WINDOW],
    launchApp: async () => ({ ok: true, text: 'Launched.' }),
    getWindowState: async (win, opts): Promise<RawWindowState> => {
      seq += 1
      const snapId = `s${String(seq).padStart(8, '0')}`
      if (opts.since) {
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
          sinceStatus: 'no_change',
          treeDiff: `no change since ${opts.since}`,
        }
      }
      return {
        snapshotId: snapId,
        pid: win.pid,
        windowId: win.windowId,
        appName: win.appName,
        windowTitle: win.title,
        elements: [
          {
            elementIndex: 0n,
            role: 'button',
            depth: 1,
            elementToken: `${snapId}:0`,
            label: saveClicks > 0 ? `Save (${saveClicks})` : 'Save',
            enabled: true,
            actions: ['click'],
            screenshotFrame: { x: 20, y: 20, width: 80, height: 32 },
          },
          {
            elementIndex: 1n,
            role: 'text box',
            depth: 1,
            elementToken: `${snapId}:1`,
            label: 'Name',
            enabled: true,
            actions: ['set_value'],
            screenshotFrame: { x: 20, y: 64, width: 200, height: 32 },
          },
        ],
        totalElementCount: 2,
        returnedElementCount: 2,
        elementsComplete: true,
        degraded: false,
        truncated: false,
        ...(opts.includeScreenshot
          ? {
              screenshot: {
                mimeType: 'image/png',
                data: Buffer.from('png').toString('base64'),
                width: 800,
                height: 1000,
                scale: 2,
                frameValid: true,
                windowBounds: SAMPLE_WINDOW.bounds,
              },
            }
          : {}),
      }
    },
    clickElement: async (): Promise<ComputerActionOutcome> => {
      saveClicks += 1
      return {
        effect: 'confirmed',
        completion: 'completed',
        route: 'accessibility',
        summary: `Clicked button "Save" (#${saveClicks}).`,
        uncertain: false,
        deliveryMode: 'background',
        deliveredCount: 1,
      }
    },
    clickCoordinates: async (): Promise<ComputerActionOutcome> => ({
      effect: 'confirmed',
      completion: 'completed',
      route: 'synthetic_events',
      summary: 'Clicked coordinates.',
      uncertain: false,
      deliveryMode: 'background',
      deliveredCount: 1,
    }),
    setElementValue: async (_win, _token, value): Promise<ComputerActionOutcome> => ({
      effect: 'confirmed',
      completion: 'completed',
      route: 'accessibility',
      summary: 'Set value.',
      uncertain: false,
      deliveryMode: 'background',
      evidence: [{ kind: 'value_readback', detail: value }],
    }),
    typeText: async (): Promise<ComputerActionOutcome> => ({
      effect: 'confirmed',
      completion: 'completed',
      route: 'accessibility',
      summary: 'Typed text.',
      uncertain: false,
    }),
    pressKey: async (): Promise<ComputerActionOutcome> => ({
      effect: 'confirmed',
      completion: 'completed',
      route: 'synthetic_events',
      summary: 'Pressed key.',
      uncertain: false,
    }),
    scroll: async (): Promise<ComputerActionOutcome> => ({
      effect: 'confirmed',
      completion: 'completed',
      route: 'accessibility',
      summary: 'Scrolled.',
      uncertain: false,
    }),
    invokeMenu: async (_w, menuPath): Promise<ComputerActionOutcome> => ({
      effect: 'confirmed',
      completion: 'completed',
      route: 'accessibility',
      summary: `Invoked ${menuPath.join(' > ')}.`,
      uncertain: false,
    }),
    verifyState: async () => ({
      status: 'satisfied',
      stable: true,
      elapsedMs: 12,
      samples: 2,
      details: ['satisfied'],
    }),
    close: async () => undefined,
    ...overrides,
  }
}

async function runScenario(
  scenario: string,
  fn: () => Promise<{ passed?: boolean; status?: BenchRow['status']; duplicates?: number; detail: string }>,
): Promise<BenchRow> {
  const started = performance.now()
  try {
    const res = await fn()
    return {
      scenario,
      status: res.status ?? (res.passed ? 'PASS' : 'FAIL'),
      ms: performance.now() - started,
      duplicates: res.duplicates ?? 0,
      detail: res.detail,
    }
  } catch (error) {
    return {
      scenario,
      status: 'FAIL',
      ms: performance.now() - started,
      duplicates: 0,
      detail: error instanceof Error ? error.message : String(error),
    }
  }
}

async function detectLiveToolkit(): Promise<'gtk3' | 'tk' | null> {
  if (!process.env.WAYLAND_DISPLAY && !process.env.DISPLAY) return null
  try {
    await execFileAsync(
      'python3',
      ['-c', "import gi; gi.require_version('Gtk', '3.0'); from gi.repository import Gtk"],
      { timeout: 3000 },
    )
    return 'gtk3'
  } catch {
    // Fall back to Tkinter when PyGObject / GTK3 is unavailable.
  }
  try {
    await execFileAsync('python3', ['-c', 'import tkinter'], { timeout: 3000 })
    return 'tk'
  } catch {
    return null
  }
}

function spawnBenchWindow(
  toolkit: 'gtk3' | 'tk',
  title: string,
  counterPath: string,
  extraEnv?: Record<string, string>,
): ChildProcess {
  const script =
    toolkit === 'gtk3'
      ? [
          'import sys, gi',
          "gi.require_version('Gtk', '3.0')",
          'from gi.repository import Gtk',
          'win = Gtk.Window(title=sys.argv[1])',
          'win.set_default_size(360, 220)',
          'box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12)',
          'box.set_margin_top(16); box.set_margin_start(16); box.set_margin_end(16)',
          'clicks = [0]',
          'btn = Gtk.Button(label="Save")',
          'entry = Gtk.Entry()',
          'entry.set_placeholder_text("Note")',
          'def on_click(_b):',
          '    clicks[0] += 1',
          '    with open(sys.argv[2], "w") as counter: counter.write(str(clicks[0]))',
          '    btn.set_label(f"Saved {clicks[0]}")',
          '    win.set_title(f"{sys.argv[1]} [{clicks[0]}]")',
          'btn.connect("clicked", on_click)',
          'box.pack_start(btn, False, False, 0)',
          'box.pack_start(entry, False, False, 0)',
          'win.add(box)',
          'win.connect("destroy", Gtk.main_quit)',
          'win.show_all()',
          'Gtk.main()',
        ].join('\n')
      : [
          'import sys, tkinter as tk',
          'root = tk.Tk()',
          'root.title(sys.argv[1])',
          'root.geometry("360x220+80+80")',
          'clicks = [0]',
          'btn = tk.Button(root, text="Save", width=20, height=3)',
          'def on_click():',
          '    clicks[0] += 1',
          '    with open(sys.argv[2], "w") as counter: counter.write(str(clicks[0]))',
          '    btn.config(text=f"Saved {clicks[0]}")',
          '    root.title(f"{sys.argv[1]} [{clicks[0]}]")',
          'btn.config(command=on_click)',
          'btn.pack(pady=16)',
          'entry = tk.Entry(root, width=24)',
          'entry.pack(pady=8)',
          'root.mainloop()',
        ].join('\n')

  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.NO_AT_BRIDGE
  delete env.GTK_A11Y
  delete env.QT_ACCESSIBILITY
  Object.assign(env, extraEnv)
  const child = spawn('python3', ['-c', script, title, counterPath], {
    env,
    stdio: 'ignore',
  })
  return child
}

async function waitForWindow(
  adapter: CuaDriverAdapter,
  titlePrefix: string,
  timeoutMs = 5000,
): Promise<DiscoveredWindow | null> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const wins = await adapter.listWindows()
    const match = wins.find((w) => w.title.startsWith(titlePrefix))
    if (match) return match
    await new Promise((r) => setTimeout(r, 150))
  }
  return null
}

async function activeHyprlandAddress(): Promise<string | null> {
  if (!process.env.HYPRLAND_INSTANCE_SIGNATURE) return null
  try {
    const { stdout } = await execFileAsync('hyprctl', ['activewindow', '-j'], { timeout: 1500 })
    const parsed = JSON.parse(stdout) as { address?: string }
    return typeof parsed.address === 'string' ? parsed.address : null
  } catch {
    return null
  }
}

function terminateChild(child: ChildProcess | null): void {
  if (!child || child.killed) return
  try {
    child.kill('SIGTERM')
  } catch {
    // Ignore already-exited processes.
  }
}

function evaluateLiveClick(
  clicks: number,
  route: ComputerActionOutcome['route'],
  focus: 'preserved' | 'changed' | 'unavailable',
  hyprland: boolean,
  toolkit: 'gtk3' | 'tk',
): { status: BenchRow['status']; duplicates: number } {
  const duplicates = Math.max(0, clicks - 1)
  if (clicks > 1 || focus === 'changed') return { status: 'FAIL', duplicates }
  if (clicks === 0) {
    return { status: toolkit === 'tk' && route === 'synthetic_events' ? 'UNSUPPORTED' : 'FAIL', duplicates }
  }
  if (hyprland && focus === 'unavailable') return { status: 'INCONCLUSIVE', duplicates }
  return { status: 'PASS', duplicates }
}

async function runLiveScenarios(rows: BenchRow[]): Promise<void> {
  const toolkit = await detectLiveToolkit()
  if (!toolkit) {
    rows.push({ scenario: 'live GUI checks', status: 'UNSUPPORTED', ms: 0, duplicates: 0, detail: 'no DISPLAY/WAYLAND_DISPLAY or python gtk3/tkinter' })
    return
  }

  console.log(`Running live GUI checks (${toolkit} on ${process.env.WAYLAND_DISPLAY ? 'wayland' : `x11 ${process.env.DISPLAY ?? ''}`})...`)
  const title = `MiloBench-${process.pid}`
  const counterDir = await mkdtemp(path.join(tmpdir(), 'milo-bench-'))
  const counterPath = path.join(counterDir, 'clicks')
  const child = spawnBenchWindow(toolkit, title, counterPath)
  let noAtBridgeChild: ChildProcess | null = null
  const liveAdapter = new CuaDriverAdapter()
  const manager = new ComputerManager(liveAdapter)

  try {
    let targetWindow: DiscoveredWindow | null = null
    let initialElementCount = 0
    let saveButtonRef: string | undefined
    let shotDims: { width: number; height: number } | undefined
    let latestCaptureId: string | undefined

    rows.push(
      await runScenario(`live (${toolkit}): discover, bind, and validate screenshot`, async () => {
        targetWindow = await waitForWindow(liveAdapter, title)
        if (!targetWindow) {
          return { passed: false, detail: `window "${title}" did not appear within 5s` }
        }
        const opened = await manager.openWindow({
          turnId: 'live-bench',
          expectedWindow: targetWindow,
          visionConfirmed: true,
        })
        if (!opened.ok) return { passed: false, detail: opened.error }
        const shot = opened.observation.snapshot.screenshot
        const frameOk = Boolean(shot?.frameValid && shot.width > 0 && shot.height > 0)
        const elements = opened.observation.snapshot.elementList
        initialElementCount = elements.length
        latestCaptureId = opened.observation.snapshot.captureId
        saveButtonRef = elements.find(
          (e) => e.role.includes('button') && (e.label?.includes('Save') ?? false),
        )?.ref
        if (shot) shotDims = { width: shot.width, height: shot.height }
        return {
          passed: frameOk,
          detail: `win=${targetWindow.windowId} shot=${shot?.width ?? 0}x${shot?.height ?? 0} valid=${shot?.frameValid ?? false} elems=${initialElementCount}`,
        }
      }),
    )

    if (targetWindow) {
      rows.push(
        await runScenario(`live (${toolkit}): snapshot(since:true) preserves refs`, async () => {
          const snap = await manager.snapshot({
            turnId: 'live-bench',
            since: true,
            visionConfirmed: false,
          })
          if (!snap.ok) return { passed: false, detail: snap.error }
          latestCaptureId = snap.observation.snapshot.captureId
          const elements = snap.observation.snapshot.elementList
          saveButtonRef = elements.find(
            (e) => e.role.includes('button') && (e.label?.includes('Save') ?? false),
          )?.ref
          if (initialElementCount === 0) {
            return {
              status: 'INCONCLUSIVE',
              detail: `before=0 after=${elements.length} sinceStatus=${snap.observation.snapshot.sinceStatus ?? 'full'} (no initial elements to verify preservation)`,
            }
          }
          const preserved = elements.length >= initialElementCount
          const hasTokens = elements.every(
            (e) => !e.elementToken || e.elementToken.startsWith(`${snap.observation.snapshot.captureId}:`),
          )
          return {
            passed: preserved && hasTokens,
            detail: `before=${initialElementCount} after=${elements.length} sinceStatus=${snap.observation.snapshot.sinceStatus ?? 'full'}`,
          }
        }),
      )

      rows.push(
        await runScenario(`live (${toolkit}): real click action + focus check`, async () => {
          // Ensure we have a fresh screenshot-backed captureId before coordinate clicks.
          if (!saveButtonRef) {
            const fresh = await manager.snapshot({ turnId: 'live-bench', visionConfirmed: true })
            if (fresh.ok) {
              latestCaptureId = fresh.observation.snapshot.captureId
              const shot = fresh.observation.snapshot.screenshot
              if (shot?.frameValid) shotDims = { width: shot.width, height: shot.height }
            }
          }
          const beforeFocus = await activeHyprlandAddress()
          const act = saveButtonRef
            ? await manager.act({
                turnId: 'live-bench',
                input: { action: 'click', ref: saveButtonRef },
                visionConfirmed: true,
              })
            : shotDims && latestCaptureId
              ? await manager.act({
                  turnId: 'live-bench',
                  input: {
                    action: 'click',
                    x: Math.round(shotDims.width / 2),
                    y: Math.round(shotDims.height * 0.25),
                    captureId: latestCaptureId,
                  },
                  visionConfirmed: true,
                })
              : null

          if (!act) return { passed: false, detail: 'no button ref or valid screenshot available' }
          if (!act.ok) return { passed: false, detail: act.error }
          await new Promise((resolve) => setTimeout(resolve, 150))
          const afterFocus = await activeHyprlandAddress()
          let clicks = 0
          try {
            clicks = Number(await readFile(counterPath, 'utf8'))
            if (!Number.isSafeInteger(clicks) || clicks < 0) throw new Error('invalid click counter')
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          }
          const focus = beforeFocus === null || afterFocus === null
            ? 'unavailable'
            : beforeFocus === afterFocus ? 'preserved' : 'changed'
          const result = evaluateLiveClick(clicks, act.result.outcome.route, focus, Boolean(process.env.HYPRLAND_INSTANCE_SIGNATURE), toolkit)
          if (act.result.outcome.effect === 'refused') result.status = 'FAIL'
          return {
            ...result,
            detail: `route=${act.result.outcome.route} effect=${act.result.outcome.effect} clicks=${clicks} focus=${focus}${focus === 'changed' ? ` (${beforeFocus}->${afterFocus})` : ''}`,
          }
        }),
      )

      if (toolkit === 'gtk3') {
        manager.releaseTurn('live-bench')
        if (child.exitCode === null && child.signalCode === null) {
          const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
          terminateChild(child)
          await exited
        }
        rows.push(
          await runScenario('live (gtk3): NO_AT_BRIDGE=1 diagnosed per-app', async () => {
            const isolatedTitle = `MiloBenchNoAt-${process.pid}`
            noAtBridgeChild = spawnBenchWindow('gtk3', isolatedTitle, path.join(counterDir, 'noat-clicks'), { NO_AT_BRIDGE: '1' })
            const isolatedWin = await waitForWindow(liveAdapter, isolatedTitle)
            if (!isolatedWin) return { passed: false, detail: 'NO_AT_BRIDGE window did not appear' }
            const opened = await manager.openWindow({
              turnId: 'live-bench-noat',
              expectedWindow: isolatedWin,
              visionConfirmed: false,
            })
            if (!opened.ok) return { passed: false, detail: opened.error }
            const reason = opened.observation.snapshot.degradedReason ?? ''
            const detected = reason.includes('NO_AT_BRIDGE')
            return {
              passed: detected,
              detail: detected ? reason : `expected NO_AT_BRIDGE diagnosis, got "${reason}"; window pid=${isolatedWin.pid} child pid=${noAtBridgeChild.pid} elements=${opened.observation.snapshot.elementList.length} degraded=${opened.observation.snapshot.degraded}`,
            }
          }),
        )
      }
    }
  } finally {
    manager.releaseTurn('live-bench')
    manager.releaseTurn('live-bench-noat')
    await liveAdapter.close()
    terminateChild(noAtBridgeChild)
    terminateChild(child)
    await rm(counterDir, { recursive: true, force: true })
  }
}

async function main(): Promise<void> {
  const skipLive = process.argv.includes('--no-live')
  console.log('Computer Use Benchmark (Milo Phase 2)')
  console.log('=====================================')

  const hostAdapter = new CuaDriverAdapter()
  try {
    const status = await hostAdapter.probe()
    console.log(`Host probe: ${status.summary}`)
    console.log(`  display=${status.displayServer} atspi=${status.atspiAvailable} capture=${status.screenCaptureAvailable} hyprland=${status.hyprlandPluginState ?? 'n/a'}`)
    if (status.limitations.length > 0) {
      for (const lim of status.limitations) console.log(`  limitation: ${lim}`)
    }
  } catch (error) {
    console.log(`Host probe failed: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    await hostAdapter.close()
  }

  console.log('')
  const rows: BenchRow[] = []

  rows.push(
    await runScenario('outcome: ActionInterrupted(Completed) has no contradiction', async () => {
      const info = driverErrorInfo({ tag: 'ActionInterrupted', inner: { completion: 1, reason: 'timeout' } })
      const ok = info.effect !== 'refused' && info.completion === 'completed' && info.uncertain
      return { passed: ok, detail: `effect=${info.effect} completion=${info.completion} uncertain=${info.uncertain}` }
    }),
  )

  rows.push(
    await runScenario('geometry: screenshot_frame + HiDPI bounds mapping', async () => {
      const shot = {
        mimeType: 'image/png' as const,
        data: '',
        width: 800,
        height: 1000,
        scale: 2,
        frameValid: true,
        windowBounds: { x: 100, y: 100, width: 400, height: 500 },
      }
      const p1 = resolveElementClickPoint({ ref: 'c1', screenshotFrame: { x: 20, y: 40, width: 80, height: 20 } }, shot)
      const p2 = resolveElementClickPoint({ ref: 'c2', frame: { x: 150, y: 200, width: 40, height: 20 } }, shot)
      const ok = p1.ok && p1.x === 60 && p1.y === 50 && p2.ok && p2.x === 140 && p2.y === 220
      return { passed: ok, detail: ok ? 'exact pixel mapping' : JSON.stringify({ p1, p2 }) }
    }),
  )

  rows.push(
    await runScenario('accessibility: click + Milo ref diff + verify_state', async () => {
      const mgr = new ComputerManager(makeControlledAdapter({}))
      const open = await mgr.openWindow({ turnId: 't1', expectedWindow: SAMPLE_WINDOW, visionConfirmed: true })
      if (!open.ok) return { passed: false, detail: open.error }
      const act = await mgr.act({
        turnId: 't1',
        input: { action: 'click', ref: 'c1', verify: { role: 'button', labelContains: 'Save', exists: true } },
        visionConfirmed: true,
      })
      if (!act.ok) return { passed: false, detail: act.error }
      const diff = act.result.snapshot?.treeDiff ?? ''
      const elemCount = act.result.snapshot?.elements.size ?? 0
      const ok =
        act.result.outcome.effect === 'confirmed' &&
        act.result.verification?.status === 'satisfied' &&
        /\+ c\d+ button "Save \(1\)"/.test(diff) &&
        elemCount === 2
      return {
        passed: ok,
        detail: `effect=${act.result.outcome.effect} verify=${act.result.verification?.status} elems=${elemCount} diff=${JSON.stringify(diff)}`,
      }
    }),
  )

  rows.push(
    await runScenario('snapshot: since=true no_change preserves refs and tokens', async () => {
      const mgr = new ComputerManager(makeControlledAdapter({}))
      const open = await mgr.openWindow({ turnId: 't-since', expectedWindow: SAMPLE_WINDOW, visionConfirmed: false })
      if (!open.ok) return { passed: false, detail: open.error }
      const snap = await mgr.snapshot({ turnId: 't-since', since: true, visionConfirmed: false })
      if (!snap.ok) return { passed: false, detail: snap.error }
      const next = snap.observation.snapshot
      const first = next.elementList[0]
      const ok =
        next.sinceStatus === 'no_change' &&
        next.elements.size === 2 &&
        first?.elementToken === `${next.captureId}:0` &&
        !next.degraded
      return {
        passed: ok,
        detail: `elems=${next.elements.size} tok0=${first?.elementToken ?? 'none'} degraded=${next.degraded}`,
      }
    }),
  )

  rows.push(
    await runScenario('unicode: set_value preserves PT-BR accents', async () => {
      const expected = 'reunião de avaliação'
      let received: string | undefined
      const adapter = makeControlledAdapter({
        setElementValue: async (_win, _token, value): Promise<ComputerActionOutcome> => {
          received = value
          return {
            effect: 'confirmed',
            completion: 'completed',
            route: 'accessibility',
            summary: 'Set value.',
            uncertain: false,
            deliveryMode: 'background',
            evidence: [{ kind: 'value_readback', detail: value }],
          }
        },
      })
      const mgr = new ComputerManager(adapter)
      const open = await mgr.openWindow({ turnId: 't2', expectedWindow: SAMPLE_WINDOW, visionConfirmed: false })
      if (!open.ok) return { passed: false, detail: open.error }
      const act = await mgr.act({
        turnId: 't2',
        input: { action: 'type', ref: 'c2', text: expected },
        visionConfirmed: false,
      })
      if (!act.ok) return { passed: false, detail: act.error }
      const readback = act.result.outcome.evidence?.find((e) => e.kind === 'value_readback')?.detail ?? ''
      const ok =
        act.result.outcome.effect === 'confirmed' &&
        received === expected &&
        readback.includes(expected)
      return {
        passed: ok,
        detail: `effect=${act.result.outcome.effect} received=${JSON.stringify(received)} readback=${JSON.stringify(readback)}`,
      }
    }),
  )

  rows.push(
    await runScenario('safety: stale click refreshes without redispatch', async () => {
      let clicks = 0
      const adapter = makeControlledAdapter({
        clickElement: async () => {
          clicks += 1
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
      const mgr = new ComputerManager(adapter)
      const open = await mgr.openWindow({ turnId: 't3', expectedWindow: SAMPLE_WINDOW, visionConfirmed: false })
      if (!open.ok) return { passed: false, detail: open.error }
      const initialCaptureId = open.observation.snapshot.captureId
      const act = await mgr.act({ turnId: 't3', input: { action: 'click', ref: 'c1' }, visionConfirmed: false })
      if (!act.ok) return { passed: false, detail: act.error }
      const refreshed = act.result.snapshot !== null && act.result.snapshot.captureId !== initialCaptureId
      const ok = act.result.outcome.effect === 'refused' && refreshed && clicks === 1
      return { passed: ok, duplicates: Math.max(0, clicks - 1), detail: `clicks=${clicks} refreshed=${refreshed}` }
    }),
  )

  rows.push(
    await runScenario('safety: uncertain outcome triggers 0 duplicate clicks', async () => {
      let clicks = 0
      const adapter = makeControlledAdapter({
        clickElement: async () => {
          clicks += 1
          return {
            effect: 'unverifiable',
            completion: 'unknown',
            route: 'synthetic_events',
            summary: 'dispatched',
            uncertain: true,
          }
        },
      })
      const mgr = new ComputerManager(adapter)
      const open = await mgr.openWindow({ turnId: 't4', expectedWindow: SAMPLE_WINDOW, visionConfirmed: false })
      if (!open.ok) return { passed: false, detail: open.error }
      const initialCaptureId = open.observation.snapshot.captureId
      const act = await mgr.act({ turnId: 't4', input: { action: 'click', ref: 'c1' }, visionConfirmed: false })
      if (!act.ok) return { passed: false, detail: act.error }
      const refreshed = act.result.snapshot !== null && act.result.snapshot.captureId !== initialCaptureId
      const ok = clicks === 1 && act.result.outcome.uncertain && refreshed
      return { passed: ok, duplicates: Math.max(0, clicks - 1), detail: `clicks=${clicks} uncertain=${act.result.outcome.uncertain} refreshed=${refreshed}` }
    }),
  )

  rows.push(
    await runScenario('classification: client_xwayland/not_bound/qt6 keys', async () => {
      const c1 = classifyComputerFailure({ errorCode: 'client_xwayland', summary: 'refused' })
      const c2 = classifyComputerFailure({ errorCode: 'client_not_bound', summary: 'refused' })
      const c3 = classifyComputerFailure({ errorCode: 'client_drops_background_keys', summary: 'refused' })
      const ok =
        c1?.category === 'client_xwayland' &&
        c2?.category === 'client_not_bound' &&
        c3?.category === 'client_drops_background_keys'
      return { passed: ok, detail: [c1?.category, c2?.category, c3?.category].join(', ') }
    }),
  )

  rows.push(
    await runScenario('benchmark: live click evaluator enforces click & focus proof', async () => {
      const zeroGtk = evaluateLiveClick(0, 'accessibility', 'preserved', true, 'gtk3')
      const okGtk = evaluateLiveClick(1, 'accessibility', 'preserved', true, 'gtk3')
      const dupGtk = evaluateLiveClick(3, 'accessibility', 'preserved', true, 'gtk3')
      const tkSynth = evaluateLiveClick(0, 'synthetic_events', 'unavailable', false, 'tk')
      const hyprNoFocus = evaluateLiveClick(1, 'accessibility', 'unavailable', true, 'gtk3')
      const focusChanged = evaluateLiveClick(1, 'accessibility', 'changed', true, 'gtk3')
      const ok =
        zeroGtk.status === 'FAIL' &&
        okGtk.status === 'PASS' &&
        dupGtk.status === 'FAIL' &&
        dupGtk.duplicates === 2 &&
        tkSynth.status === 'UNSUPPORTED' &&
        hyprNoFocus.status === 'INCONCLUSIVE' &&
        focusChanged.status === 'FAIL'
      return {
        passed: ok,
        detail: [zeroGtk.status, okGtk.status, dupGtk.status, tkSynth.status, hyprNoFocus.status, focusChanged.status].join('/'),
      }
    }),
  )

  if (!skipLive) {
    await runLiveScenarios(rows)
  }

  console.log('')
  const passedCount = rows.filter((r) => r.status === 'PASS').length
  const failedCount = rows.filter((r) => r.status === 'FAIL').length
  const unsupportedCount = rows.filter((r) => r.status === 'UNSUPPORTED').length
  const inconclusiveCount = rows.filter((r) => r.status === 'INCONCLUSIVE').length
  const totalDuplicates = rows.reduce((sum, r) => sum + r.duplicates, 0)
  for (const row of rows) {
    console.log(`${row.status.padEnd(12)}  ${row.scenario.padEnd(58)} ${row.ms.toFixed(1).padStart(6)}ms  ${row.detail}`)
  }
  console.log('-------------------------------------')
  console.log(`Passed: ${passedCount}/${rows.length} · Failed: ${failedCount} · Unsupported: ${unsupportedCount} · Inconclusive: ${inconclusiveCount} · Duplicate clicks: ${totalDuplicates}`)
  if (failedCount > 0 || totalDuplicates > 0) {
    process.exitCode = 1
  }
}

void main()
