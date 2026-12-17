import process from 'node:process'
import { stripVTControlCharacters } from 'node:util'
import type { UpdateIo } from './update.js'

const frames = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'
const seconds = (start: number) => `${((performance.now() - start) / 1000).toFixed(1)}s`

export class UpdateProgress {
  private readonly started = performance.now()
  private active?: { start: number; failure: string }
  private timer?: NodeJS.Timeout
  private readonly color: boolean
  private readonly animate: boolean
  readonly io: UpdateIo

  constructor(
    io: Partial<UpdateIo>,
    verbose: boolean,
    private readonly terminal: Pick<NodeJS.WriteStream, 'isTTY' | 'columns' | 'write'> = process.stdout,
  ) {
    const interactive = !io.out && terminal.isTTY && process.env.TERM !== 'dumb'
    this.color = interactive && process.env.NO_COLOR === undefined
    this.animate = this.color && !verbose
    const write = (send: (line: string) => void, line: string) => {
      this.clear()
      send(this.color ? line : stripVTControlCharacters(line))
    }
    this.io = {
      out: line => write(io.out ?? (text => terminal.write(`${text}\n`)), line),
      err: line => write(io.err ?? console.error, line),
    }
  }

  private style(code: number, text: string) {
    return this.color ? `\x1b[${code}m${text}\x1b[0m` : text
  }

  title(rollback: boolean) {
    this.io.out(`  ${this.style(1, rollback ? 'Milo rollback' : 'Milo update')}\n`)
  }

  current(hash: string) {
    this.io.out(`  ${this.style(32, '✓')} Already up to date  ·  ${hash}`)
  }

  range(from: string, to: string, count = 0, label = '') {
    const commits = count ? `  ·  ${count} commit${count === 1 ? '' : 's'}` : ''
    this.io.out(`  ${from === to ? to : `${from} → ${to}`}${label}${commits}\n`)
  }

  commits(list: string, count: number) {
    if (!list) return
    this.io.out('')
    const lines = list.split('\n').filter(Boolean).slice(0, 10)
    for (const line of lines) this.io.out(formatUpdateCommitLine(line, this.color))
    const rest = count - lines.length
    if (rest > 0) this.note(`… and ${rest} more commit${rest === 1 ? '' : 's'}`)
  }

  note(message: string) {
    this.io.out(this.style(2, `  ${message}`))
  }

  start(label: string, failure: string) {
    this.clear()
    this.active = { start: performance.now(), failure }
    if (!this.animate) return
    let frame = 0
    // Leave the cursor visible so even abrupt termination cannot hide it.
    const draw = () => {
      const width = Math.max(0, this.terminal.columns - 1)
      const line = `  ${frames[frame++ % frames.length]} ${label}`
      this.terminal.write(`\r\x1b[2K${line.slice(0, width)}`)
    }
    draw()
    this.timer = setInterval(draw, 80)
    this.timer.unref()
    process.once('exit', this.clear)
    process.prependOnceListener('SIGINT', this.interrupt)
    process.prependOnceListener('SIGTERM', this.interrupt)
  }

  private interrupt = (signal: NodeJS.Signals) => {
    this.clear()
    // Preserve other handlers (including lock cleanup) or the default signal action.
    if (!process.listenerCount(signal)) process.kill(process.pid, signal)
  }

  private clear = () => {
    if (!this.timer) return
    clearInterval(this.timer)
    this.timer = undefined
    process.off('exit', this.clear)
    process.off('SIGINT', this.interrupt)
    process.off('SIGTERM', this.interrupt)
    this.terminal.write('\r\x1b[2K')
  }

  stop() {
    this.clear()
    this.active = undefined
  }

  done(label: string) {
    this.row(label, true)
  }

  fail() {
    if (this.active) this.row(this.active.failure, false)
  }

  private row(label: string, ok: boolean) {
    if (!this.active) return
    const duration = seconds(this.active.start)
    this.stop()
    const width = Math.min(46, (this.terminal.columns || 80) - 1)
    const space = width - 4 - label.length - duration.length
    const gap = space > 0 ? ' '.repeat(space) : '\n    '
    const mark = ok ? this.style(32, '✓') : this.style(31, '✗')
    this.io.out(`  ${mark} ${label}${gap}${this.style(2, duration)}`)
  }

  failure(message: string, rollback: boolean) {
    this.fail()
    this.io.err(`\n  ${message}`)
    this.io.err(`\n  ${rollback ? 'Rollback' : 'Update'} failed after ${seconds(this.started)}`)
  }

  finish(action: string) {
    this.io.out(`\n  ${this.style(32, action)} in ${seconds(this.started)}`)
  }
}

function formatUpdateCommitLine(line: string, color: boolean): string {
  const trimmed = stripVTControlCharacters(line).trim()
  if (!color || !trimmed) return `  ${trimmed}`
  const space = trimmed.indexOf(' ')
  if (space === -1) return `  \x1b[33m${trimmed}\x1b[0m`
  const hash = trimmed.slice(0, space)
  const rest = trimmed.slice(space + 1)
  const colon = rest.indexOf(': ')
  if (colon > 0 && colon <= 24 && !rest.slice(0, colon).includes(' ')) {
    const area = rest.slice(0, colon + 1)
    const subject = rest.slice(colon + 1)
    return `  \x1b[33m${hash}\x1b[0m \x1b[36m${area}\x1b[0m${subject}`
  }
  return `  \x1b[33m${hash}\x1b[0m ${rest}`
}
