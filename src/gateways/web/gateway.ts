import process from 'node:process'
import type { AgentRuntime } from '../../core/runtime.js'
import type { OutgoingMessage } from '../../core/outgoing.js'
import { hyperlink } from '../../util/terminal.js'
import type { Gateway } from '../types.js'
import {
  bindProblem,
  startWebServer,
  webReachLines,
  webUiBuilt,
  type RunningWebServer,
  type WebhookHandler,
} from './http.js'
import { clearLiveWebState, writeLiveWebState } from './live.js'

export interface WebGatewayOptions {
  runtime: AgentRuntime
  cwd: string
  host: string
  port: number
  token?: string
  onWebhook?: WebhookHandler
}

/**
 * The web UI as a gateway, so `milo serve` starts it beside the bots instead of
 * it being a process nobody knows how to launch. `deliver` is the one thing it
 * can be written to out of band with — a routine's answer, which lands in the
 * conversation's session when nobody is watching and is broadcast when somebody
 * is.
 */
export class WebGateway implements Gateway {
  readonly id = 'web' as const
  private running: RunningWebServer | null = null
  private exitHook: (() => void) | null = null

  constructor(private readonly options: WebGatewayOptions) {}

  async start(): Promise<void> {
    try {
      this.running = await startWebServer({
        runtime: this.options.runtime,
        cwd: this.options.cwd,
        host: this.options.host,
        port: this.options.port,
        token: this.options.token,
        onWebhook: this.options.onWebhook,
        onTokenChange: ({ url, urls }) => {
          const boundPort = Number(new URL(url).port) || this.options.port
          writeLiveWebState({
            pid: process.pid,
            host: this.options.host,
            port: boundPort,
            url,
            urls,
          })
        },
      })
    } catch (error) {
      // A port someone else holds must not take the daemon down with it: the bots
      // are a working install on their own, and the web UI is one surface among
      // them. Said out loud — with the address it tried, and in terms of what to
      // change — because a silent skip reads as a feature that is on.
      const { host, port } = this.options
      console.error(`✗ the web UI did not start at ${host}:${port}: ${bindProblem(error, host, port)}`)
      this.running = null
      return
    }
    const boundPort = Number(new URL(this.running.url).port) || this.options.port
    writeLiveWebState({
      pid: process.pid,
      host: this.options.host,
      port: boundPort,
      url: this.running.url,
      urls: this.running.urls,
    })
    this.exitHook = () => clearLiveWebState(process.pid)
    process.once('exit', this.exitHook)
    if (!webUiBuilt()) {
      console.error('! the web UI is not built — run `npm run build:web`, then reload the page')
    }
    console.error(`Milo web · ${hyperlink(this.running.url)}`)
    for (const line of webReachLines(this.options.host, this.running.urls)) console.error(line)
  }

  async stop(): Promise<void> {
    if (this.exitHook) {
      process.removeListener('exit', this.exitHook)
      this.exitHook = null
    }
    clearLiveWebState(process.pid)
    await this.running?.stop()
    this.running = null
  }

  async deliver(chatId: string, message: OutgoingMessage): Promise<void> {
    if (!this.running) throw new Error('the web UI is not running')
    await this.running.deliver(chatId, message)
  }

  /** Shows a finished job's announcement, already written to the transcript. */
  async showNotice(chatId: string, message: OutgoingMessage): Promise<void> {
    await this.running?.showNotice(chatId, message)
  }

  /** A routine ran: every page open on the web UI re-reads the history it shows. */
  routinesChanged(): void {
    this.running?.routinesChanged()
  }

  crewChanged(): void {
    this.running?.crewChanged()
  }

  triggersChanged(): void {
    this.running?.triggersChanged()
  }
}
