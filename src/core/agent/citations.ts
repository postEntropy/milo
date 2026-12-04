const MAX_OPEN_ANNOTATION_CHARS = 4096

/**
 * Matches a complete PUA-delimited OpenAI annotation block:
 * `\ue200cite\ue202turn1search0\ue202turn1search1\ue201`, `filecite`, `navlist`, `entity`, etc.
 */
const PUA_BLOCK_RE = /([ \t]*)\ue200([^\ue200\ue201]*)\ue201/g

/**
 * Matches a plain-text leaked citation token (when PUA delimiters were stripped
 * upstream or omitted by the model), e.g. `citeturn1search0turn1search1`.
 * Only matches when followed by a non-alphanumeric character (or end-of-input in `finish`).
 */
const PLAIN_CITE_DONE_RE = /([ \t]*)\bcite(?:turn\d+[a-z]+\d+)+\b(?=[^a-z0-9])/g
const PLAIN_CITE_END_RE = /([ \t]*)\bcite(?:turn\d+[a-z]+\d+)+\b$/

/**
 * Matches a trailing prefix that could still become a plain-text `citeturn...`
 * token once more chunks arrive.
 */
const PLAIN_CITE_TAIL_RE =
  /([ \t]*)\b(?:cite(?:t(?:u(?:rn?)?)?)?|citeturn[a-z0-9]*)$/

/** Stray OpenAI Private Use Area delimiters (`\ue200`–`\ue20f`). */
const STRAY_PUA_RE = /[\ue200-\ue20f]/g

function extractEntityName(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('[')) return ''
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (Array.isArray(parsed) && typeof parsed[1] === 'string') {
      return parsed[1]
    }
  } catch {
    return ''
  }
  return ''
}

function shouldDropLeadingSpace(after: string): boolean {
  if (!after) return false
  const next = after[0]!
  return next === ' ' || next === '\t' || next === '\n' || next === '\r' || '.,;:!?)]'.includes(next)
}

/**
 * Strips leaked model citation/annotation tokens from a streaming text response.
 *
 * OpenAI models (especially via ChatGPT / Responses or distilled weights) can
 * emit internal citation blocks like `\ue200cite\ue202turn1search0\ue201` or
 * plain-text `citeturn1search0turn1search1`. Because these arrive across chunk
 * boundaries, `CitationFilter` buffers only when a potential citation or
 * trailing horizontal whitespace is at the end of the current chunk.
 */
export class CitationFilter {
  private held = ''
  private trimmedBeforeCitation = false

  push(delta: string): string {
    if (!delta) return ''
    this.held += delta
    return this.drain(false)
  }

  finish(): string {
    return this.drain(true)
  }

  private drain(final: boolean): string {
    this.resolvePendingSpace(final)
    this.stripCompleteBlocks(final)

    if (final) {
      this.held = this.held.replace(STRAY_PUA_RE, '')
      this.resolvePendingSpace(true)
      const out = this.held
      this.held = ''
      this.trimmedBeforeCitation = false
      return out
    }

    const keepFrom = this.holdIndex()
    if (keepFrom <= 0) return ''
    const emit = this.held.slice(0, keepFrom).replace(STRAY_PUA_RE, '')
    this.held = this.held.slice(keepFrom)
    return emit
  }

  private resolvePendingSpace(final: boolean): void {
    if (!this.trimmedBeforeCitation) return
    const spaceMatch = /^[ \t]+/.exec(this.held)
    if (!spaceMatch) {
      this.trimmedBeforeCitation = false
      return
    }
    const after = this.held.slice(spaceMatch[0].length)
    if (!after) {
      if (final) {
        this.held = ''
        this.trimmedBeforeCitation = false
      }
      return
    }
    // If another citation starts right after the space, wait for it to strip first.
    if (after.startsWith('\ue200') || PLAIN_CITE_TAIL_RE.test(after)) return
    if (shouldDropLeadingSpace(after)) {
      this.held = after
    }
    this.trimmedBeforeCitation = false
  }

  private stripCompleteBlocks(final: boolean): void {
    for (;;) {
      let changed = false

      PUA_BLOCK_RE.lastIndex = 0
      const puaMatch = PUA_BLOCK_RE.exec(this.held)
      if (puaMatch) {
        const [full, leadingSpace, body] = puaMatch
        const before = this.held.slice(0, puaMatch.index)
        const after = this.held.slice(puaMatch.index + full.length)
        let replacement = ''
        if (body.startsWith('entity\ue202')) {
          const entity = extractEntityName(body.slice('entity\ue202'.length))
          replacement = entity ? `${leadingSpace}${entity}` : this.keepSpaceOrDefer(leadingSpace, after, final)
        } else {
          replacement = this.keepSpaceOrDefer(leadingSpace, after, final)
        }
        this.held = before + replacement + after
        changed = true
        continue
      }

      PLAIN_CITE_DONE_RE.lastIndex = 0
      const plainMatch = PLAIN_CITE_DONE_RE.exec(this.held)
      if (plainMatch) {
        const [full, leadingSpace] = plainMatch
        const before = this.held.slice(0, plainMatch.index)
        const after = this.held.slice(plainMatch.index + full.length)
        const replacement = this.keepSpaceOrDefer(leadingSpace, after, final)
        this.held = before + replacement + after
        changed = true
        continue
      }

      if (final) {
        const endMatch = PLAIN_CITE_END_RE.exec(this.held)
        if (endMatch) {
          this.held = this.held.slice(0, endMatch.index)
          changed = true
          continue
        }
      }

      if (!changed) break
    }

    if (final && this.held.includes('\ue200')) {
      // An unclosed `\ue200...` at end of stream: drop it if it looks like a citation/annotation.
      this.held = this.held.replace(/([ \t]*)\ue200(?:cite|filecite|navlist|image_group|view|search|news)\ue202[\s\S]*$/, '')
    }
  }

  private keepSpaceOrDefer(leadingSpace: string, after: string, final: boolean): string {
    if (!leadingSpace) return ''
    if (!after) {
      if (final) return ''
      this.trimmedBeforeCitation = true
      return leadingSpace
    }
    if (shouldDropLeadingSpace(after)) return ''
    if (after.startsWith('\ue200')) {
      this.trimmedBeforeCitation = true
      return leadingSpace
    }
    return leadingSpace
  }

  private holdIndex(): number {
    let holdFrom = this.held.length

    const openPua = this.held.lastIndexOf('\ue200')
    if (openPua !== -1 && this.held.length - openPua <= MAX_OPEN_ANNOTATION_CHARS) {
      let start = openPua
      while (start > 0 && (this.held[start - 1] === ' ' || this.held[start - 1] === '\t')) {
        start -= 1
      }
      holdFrom = Math.min(holdFrom, start)
    }

    const plainTail = PLAIN_CITE_TAIL_RE.exec(this.held)
    if (plainTail) {
      holdFrom = Math.min(holdFrom, plainTail.index)
    }

    const trailingSpaces = /[ \t]+$/.exec(this.held)
    if (trailingSpaces) {
      holdFrom = Math.min(holdFrom, trailingSpaces.index)
    }

    return holdFrom
  }
}

/** Strips leaked model citation/annotation tokens from a complete string. */
export function stripModelCitations(text: string): string {
  if (!text) return text
  const filter = new CitationFilter()
  return filter.push(text) + filter.finish()
}
