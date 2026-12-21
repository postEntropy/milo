import { setTimeout as delay } from 'node:timers/promises'
import { errorMessage } from '../../util/errors.js'
import type { Observation } from './observer.js'

export type BrowserActionResult = { note: string } & (
  | { observation?: Observation; refreshError?: never }
  | { observation?: never; refreshError: string }
)

// Allow a few frames for local handlers. A driver with network visibility can
// extend the wait while a request is pending, bounded even on streaming pages.
export async function waitForPage(signal: AbortSignal, busy?: () => boolean): Promise<void> {
  const deadline = Date.now() + 750
  do {
    await delay(50, undefined, { signal })
  } while (busy?.() && Date.now() < deadline)
}

const TRANSIENT_NAV_ERROR_RE =
  /Cannot find context with specified id|Execution context was destroyed|Receiving end does not exist|message port closed/i

export async function refreshAfterAction(
  note: string,
  signal: AbortSignal,
  observe: () => Promise<Observation>,
  busy?: () => boolean,
): Promise<BrowserActionResult> {
  try {
    await waitForPage(signal, busy)
    return { note, observation: await observe() }
  } catch (error) {
    if (signal.aborted) throw error
    if (TRANSIENT_NAV_ERROR_RE.test(errorMessage(error))) {
      await delay(250, undefined, { signal })
      await waitForPage(signal, busy)
      try {
        return { note, observation: await observe() }
      } catch (retryError) {
        if (signal.aborted) throw retryError
        return { note, refreshError: errorMessage(retryError) }
      }
    }
    return { note, refreshError: errorMessage(error) }
  }
}
