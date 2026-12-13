import { tokenize } from './tokenize.js'
import type { EvidenceStatus, MemoryItem, RecallOptions } from './types.js'

const common = new Set(['use', 'uses', 'uso', 'usa', 'usar', 'prefer', 'prefiro'])

export function specificMatch(terms: Set<string>, text: string): boolean {
  return [...tokenize(text)].some(term => terms.has(term) && !common.has(term))
}

// A shared name alone cannot establish a particular attribute. Match aliases
// on both sides, including when the question switches languages.
const attributes = [
  ['birthday', 'birthdate', 'aniversario', 'nascimento'],
  ['password', 'passphrase', 'senha'],
  ['telephone', 'phone', 'telefone', 'celular'],
  ['email', 'mailbox'],
  ['salary', 'salario'],
  ['postcode', 'cep', 'zipcode'],
]

export function evidence(query: string, items: MemoryItem[]) {
  const terms = tokenize(query)
  const question = /[?]|\b(?:when|what|which|where|qual|quando|onde)\b/i.test(query)
  const requested = question ? attributes.filter(group => group.some(term => terms.has(term))) : []
  // A different person's matching attribute is still the wrong answer.
  const names = requested.length ? (query.match(/\b\p{Lu}\p{Ll}+/gu) ?? [])
    .slice(/^[A-Z]/.test(query) ? 1 : 0)
    .flatMap(name => [...tokenize(name)])
    .filter(name => !requested.some(group => group.includes(name))) : []
  const candidates = items.filter(item => {
    if (!requested.length) return true
    const words = tokenize(item.text)
    return names.every(name => words.has(name)) && requested.some(group => group.some(term => words.has(term))) &&
      !item.text.trim().endsWith('?')
  })
  // For a focused question, keep complementary evidence but drop a strict
  // subset of the terms already matched by one stronger result.
  const focused = query.includes('?') && !/\b(and|both|compare|change|ambos|mudou)\b/i.test(query) &&
    !/\be\b/i.test(query.replace(/^(qual|quem|como|onde|quando|o que) e /i, ''))
  const overlap = candidates.map(item => {
    const tokens = tokenize(item.text)
    return [...terms].filter(term => tokens.has(term))
  })
  const specific = overlap.some(hit => hit.some(term => !common.has(term)))
  const matches = candidates.filter((item, index) => {
    if (!focused || item.validUntil !== undefined || item.supersedes || item.conflictsWith) return true
    const hit = overlap[index]!
    if (hit.length === 0) return true
    if (specific && hit.every(term => common.has(term))) return false
    if (item.text.trim().endsWith('?') && candidates.some(other => !other.text.trim().endsWith('?'))) return false
    return !overlap.some((other, i) => other.length > hit.length &&
      !candidates[i]!.text.trim().endsWith('?') && (hit.every(term => other.includes(term)) || (other.length >= 2 && hit.length === 1 && item.category === 'episodic')))
  })
  const covered = tokenize(matches.map(item => item.text).join(' '))
  const complete = [...terms].every(term => covered.has(term) ||
    requested.some(group => group.includes(term) && group.some(alias => covered.has(alias))))
  const supported = complete && matches.some(item => !item.text.trim().endsWith('?')) &&
    !matches.some(item => item.conflictsWith)
  const status: EvidenceStatus = !items.length ? 'unknown' : supported ? 'supported' : 'partial'
  return { status, matches } as const
}

const months = [
  'january janeiro', 'february fevereiro', 'march marco', 'april abril', 'may maio', 'june junho',
  'july julho', 'august agosto', 'september setembro', 'october outubro', 'november novembro', 'december dezembro',
]

export function temporalQuery(query: string, now = new Date()): RecallOptions {
  const normalized = query.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
  if (/\b(ever|history|historico|mudou|change|changes|antes|previously|ja usei|used to)\b/.test(normalized)) return { history: true }
  const date = normalized.match(/\b(\d{4}-\d\d-\d\d)\b/)
  if (date) {
    const asOf = Date.parse(`${date[1]}T23:59:59.999`)
    if (Number.isFinite(asOf)) return { asOf }
  }
  const month = months.findIndex(names => names.split(' ').some(name =>
    new RegExp(`\\b(?:in|em|during|durante) ${name}\\b`).test(normalized)))
  if (month >= 0) {
    const year = Number(normalized.match(/\b(?:19|20)\d{2}\b/)?.[0] ?? now.getFullYear() - Number(month > now.getMonth()))
    return { asOf: new Date(year, month + 1, 1).getTime() - 1 }
  }
  return /\b(was|were|usava|era|antigamente)\b/.test(normalized) ? { history: true } : {}
}
