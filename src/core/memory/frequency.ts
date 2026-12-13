// Match whole acknowledgements only. A short answer can still name a city,
// a person or a corrected value, and the next turn may supply its context.
const acknowledgement = /^(?:ok(?:ay)?|yes|thanks|thank you|got it|sounds good|go ahead|do it|continue|proceed|hi|hello|sim|obrigad[oa]|valeu|beleza|blz|entendi|certo|perfeito|pode(?: fazer| continuar| seguir| ir)?|continua|segue|bora|oi|ola|bom dia|boa (?:tarde|noite))$/

// A positive match controls latency only. Unrecognized wording still reaches
// the same extractor and reviewer once the Session goes quiet.
const priority = /\b(?:remember|memorize|memorise|make a note|keep in mind|from now on|going forward|i (?:prefer|like|love|hate|always|never|use|switched|moved|no longer|don['’]t like|changed)|my (?:name|preference|editor|default) is|my favou?rite|call me|actually|correction|instead of|no longer|lembra|lembre|guarda|guarde|anota|anote|nao esqueca|daqui (?:pra|para) frente|a partir de agora|prefiro|preferencia|favorit[oa]|sempre prefiro|gosto de|nao gosto|sempre uso|eu uso|meu nome|meu editor|me chama de|correcao|corrigindo|na verdade|troquei|mudei|voltei|nao uso mais|agora uso)\b/

export function memoryTiming(input: string): 'skip' | 'immediate' | 'idle' {
  const text = input.trim().toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
    .replace(/[👍👌🙏✅👏]\p{Emoji_Modifier}?/gu, ' ').replace(/\s+/g, ' ')
  if (priority.test(text)) return 'immediate'
  const trivial = text.split(/[,.!?;:]+/).every(part => {
    const phrase = part.trim().replace(/^ok(?:ay)? /, '')
    return !phrase || acknowledgement.test(phrase)
  })
  return trivial ? 'skip' : 'idle'
}

export const MEMORY_IDLE_MS = 20_000
export const MAX_BATCH_TURNS = 4
export const MAX_BATCH_CHARS = 12_000
