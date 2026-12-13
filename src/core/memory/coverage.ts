import { tokenize, words } from './tokenize.js'

// Compare each lexical hit with the best coverage for this question.
const KEEP_COVERAGE = 0.55

export function keepCovered<T extends { text: string }>(candidates: T[], terms: Set<string>): T[] {
  if (candidates.length <= 1 || !terms.size) return candidates
  const scored = candidates.map((candidate) => ({
    candidate,
    coverage: coverageOf(terms, words(candidate.text)),
  }))
  const best = scored.reduce((most, entry) => Math.max(most, entry.coverage), 0)

  return scored
    .filter(({ coverage }) => coverage >= best * KEEP_COVERAGE)
    .map(({ candidate }) => candidate)
}

/**
 * Whether the question's own words reach this note at all.
 *
 * The line between what the words found and what meaning reached — the two are
 * not worth the same, and the difference is now load-bearing outside this file:
 * `installMemory` uses it to decide whether the facts already answer the question
 * or whether the history still has something to add.
 */
export function sharesWords(query: string, text: string): boolean {
  const terms = tokenize(query)
  if (terms.size === 0) return false
  const said = new Set(words(text))
  for (const term of terms) if (said.has(term)) return true
  return false
}

/**
 * How much of the question the note carries.
 *
 * The words the question is *about* are what is counted — its filler is already
 * gone, which is why this is a share and not a count — and a note that carries
 * all of them is a note about the question.
 */
function coverageOf(terms: Set<string>, said: string[]): number {
  const present = new Set(said)
  let found = 0
  for (const term of terms) if (present.has(term)) found += 1
  return found / terms.size
}
