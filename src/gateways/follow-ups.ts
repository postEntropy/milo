import { randomBytes } from 'node:crypto'
import type { ActionRow } from './actions.js'

export const FOLLOW_UP_ACTION = 'followup'

const MAX_LABEL_CHARS = 40
const MAX_STORED_TOKENS = 200

interface StoredFollowUp {
  chatId: string
  text: string
}

/**
 * Maps short opaque button tokens to full follow-up reply texts for chat
 * gateways whose button payloads are strictly byte-bounded (Telegram: 64 bytes,
 * Discord: 100 chars).
 */
export class FollowUpButtonStore {
  private readonly tokens = new Map<string, StoredFollowUp>()

  register(chatId: string, items: string[]): ActionRow[] {
    this.clear(chatId)
    const buttons = items.map((text) => {
      const token = randomBytes(6).toString('base64url')
      this.tokens.set(token, { chatId, text })
      const label = text.length > MAX_LABEL_CHARS ? `${text.slice(0, MAX_LABEL_CHARS - 1)}…` : text
      return { id: `${FOLLOW_UP_ACTION}:${token}`, label }
    })
    this.prune()
    return buttons.length > 0 ? [buttons] : []
  }

  take(chatId: string, token: string): string | null {
    const entry = this.tokens.get(token)
    if (!entry || entry.chatId !== chatId) return null
    this.clear(chatId)
    return entry.text
  }

  clear(chatId: string): void {
    for (const [token, entry] of this.tokens) {
      if (entry.chatId === chatId) this.tokens.delete(token)
    }
  }

  clearAll(): void {
    this.tokens.clear()
  }

  private prune(): void {
    while (this.tokens.size > MAX_STORED_TOKENS) {
      const oldest = this.tokens.keys().next().value
      if (oldest === undefined) break
      this.tokens.delete(oldest)
    }
  }
}
