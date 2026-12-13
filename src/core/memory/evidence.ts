import { tokenize } from './tokenize.js'
import type { EvidenceStatus, MemoryItem, RecallOptions } from './types.js'

const common = new Set(['use', 'uses', 'uso', 'usa', 'usar', 'prefer', 'prefiro'])

export function specificMatch(terms: Set<string>, text: string): boolean {
  return [...tokenize(text)].some(term => terms.has(term) && !common.has(term))
}

// A shared name alone cannot establish a particular attribute. Match aliases
// on both sides, including when the question switches languages.
const attributes = [
  ['birthday', 'birthdate', 'born', 'aniversario', 'nascimento', 'nasceu', 'nascida', 'nascido'],
  ['password', 'passphrase', 'senha'],
  ['telephone', 'phone', 'telefone', 'celular'],
  ['email', 'mail', 'mailbox'],
  ['salary', 'salario'],
  ['postcode', 'cep', 'zipcode'],
]

const OPENING_WORDS = new Set([
  'what', 'when', 'which', 'where', 'who', 'whose', 'whom', 'how', 'why',
  'is', 'are', 'was', 'were', 'do', 'does', 'did', 'can', 'could', 'would', 'will', 'my', 'our', 'the', 'a', 'an',
  'tell', 'show', 'give', 'find', 'check', 'get', 'please', 'remind', 'list', 'read', 'send', 'say',
  'hi', 'hello', 'hey',
  'qual', 'quais', 'quando', 'onde', 'quem', 'como', 'quanto', 'quanta', 'quantos', 'quantas',
  'porque', 'por', 'para', 'o', 'os', 'as', 'meu', 'minha', 'meus', 'minhas', 'nosso', 'nossa', 'e', 'em', 'que',
  'oi', 'ola', 'fala', 'diga', 'diz', 'mostra', 'mostre', 'passa', 'passe', 'lembra', 'lembre',
  'busca', 'busque', 'verifica', 'verifique', 'veja', 'me', 'se', 'voce',
])

export function evidence(query: string, items: MemoryItem[]) {
  const terms = tokenize(query)
  const question = /[?]|\b(?:when|what|which|where|qual|quando|onde)\b/i.test(query)
  const requested = question ? attributes.filter(group => group.some(term => terms.has(term))) : []
  // A different person's or entity's matching attribute is still the wrong answer.
  const trimmedQuery = query.trim()
  const capitalized = requested.length ? [...trimmedQuery.matchAll(/\b\p{Lu}[\p{L}\p{N}]*\b/gu)] : []
  const names = capitalized
    .filter((match) => {
      const word = match[0]
      const index = match.index ?? 0
      const normalized = word.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
      const sentenceStart = index === 0 || /[.!?]\s+$/.test(trimmedQuery.slice(0, index))
      if (sentenceStart && OPENING_WORDS.has(normalized)) return false
      return true
    })
    .map(match => match[0])
    .flatMap(name => [...tokenize(name)])
    .filter(name => !requested.some(group => group.includes(name)))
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
  const status: EvidenceStatus = !matches.length ? 'unknown' : supported ? 'supported' : 'partial'
  return { status, matches } as const
}

const months = [
  'january janeiro', 'february fevereiro', 'march marco', 'april abril', 'may maio', 'june junho',
  'july julho', 'august agosto', 'september setembro', 'october outubro', 'november novembro', 'december dezembro',
]

export function temporalQuery(query: string, now = new Date()): RecallOptions {
  const normalized = query.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
  const changeCue =
    /\b(?:how (?:did|has|have) .+ chang(?:e|ed|ing)|what changed|changes? (?:over time|between|from|since)|changed (?:from|to)|past versions?|history of)\b/.test(normalized) ||
    /\b(?:como .+ mudou|o que mudou|mudancas? (?:de|ao longo|entre|desde)|mudou (?:de|para)|versoes? anteriores?|historico d[aeo])\b/.test(normalized)
  if (changeCue) return { history: true }
  const date = normalized.match(/\b(\d{4}-\d\d-\d\d)\b/)
  if (date) {
    const asOf = Date.parse(`${date[1]}T23:59:59.999`)
    if (Number.isFinite(asOf)) return { asOf }
  }
  const futureCue = /\b(?:will|next|upcoming|going to|vai|vou|irei|proxim[oa])\b/.test(normalized)
  if (!futureCue) {
    const month = months.findIndex(names => names.split(' ').some(name =>
      new RegExp(`\\b(?:(?:in|em|during|durante|of|de) ${name}|${name} (?:de )?(?:19|20)\\d{2})\\b`).test(normalized)))
    if (month >= 0) {
      const explicitYear = normalized.match(/\b((?:19|20)\d{2})\b/)?.[1]
      const year = explicitYear ? Number(explicitYear) : now.getFullYear() - Number(month > now.getMonth())
      return { asOf: new Date(year, month + 1, 1).getTime() - 1 }
    }
  }
  const pastCue = /\b(?:used to|previously|did i use|ja usei|costumava|antigamente|anteriormente|eu usava)\b/.test(normalized)
  return pastCue ? { history: true } : {}
}
