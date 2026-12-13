// Match whole acknowledgements only. A short answer can still name a city,
// a person or a corrected value, and the next turn may supply its context.
const acknowledgement = /^(?:ok(?:ay)?|yes|thanks|thank you|got it|sounds good|go ahead|do it|continue|proceed|hi|hello|sim|obrigad[oa]|valeu|beleza|blz|entendi|certo|perfeito|pode(?: fazer| continuar| seguir| ir)?|continua|segue|bora|oi|ola|bom dia|boa (?:tarde|noite))$/

export function trivialMessage(input: string): boolean {
  const text = input.trim().toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
    .replace(/[👍👌🙏✅👏\u{1F3FB}-\u{1F3FF}]/gu, ' ').replace(/\s+/g, ' ')
  return text.split(/[,.!?;:]+/).every(part => {
    const phrase = part.trim().replace(/^ok(?:ay)? /, '')
    return !phrase || acknowledgement.test(phrase)
  })
}
