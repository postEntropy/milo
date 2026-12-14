/**
 * Elements that end a line of text when they open or close, so the paragraph
 * structure of a page survives the tags being taken off.
 */
const BLOCK =
  'address|article|aside|blockquote|br|dd|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hr|li|main|nav|ol|p|pre|section|table|tbody|td|tfoot|th|thead|tr|ul'

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  apos: "'",
  gt: '>',
  hellip: '…',
  lt: '<',
  mdash: '—',
  nbsp: ' ',
  ndash: '–',
  quot: '"',
}

/** Strips comments and non-content elements before reading text or metadata. */
function stripNonContent(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript\s*>/gi, '')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg\s*>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
}

/** A page as text: no tags, no scripts, no stylesheets, paragraph breaks kept. */
export function htmlToText(html: string): string {
  const body = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript\s*>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')

  const spaced = body
    // The line breaks a page was written with are formatting, not content:
    // flatten them first, then let the block elements put the content breaks in.
    .replace(/\s+/g, ' ')
    .replace(new RegExp(`</(?:${BLOCK})\\s*>`, 'gi'), '\n')
    .replace(new RegExp(`<(?:${BLOCK})\\b[^>]*>`, 'gi'), '\n')

  return tidy(decodeEntities(spaced.replace(/<[^>]*>/g, '')))
}

/** Extracts the document `<title>` (or `og:title` / `twitter:title` meta tag) from HTML. */
export function htmlTitle(html: string): string | undefined {
  const clean = stripNonContent(html)
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(clean)
  if (titleMatch) {
    const text = decodeEntities(titleMatch[1]!.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim()
    if (text) return text
  }

  for (const match of clean.matchAll(/<meta\b([^>]*)>/gi)) {
    const attrs = match[1]!
    const nameMatch = /\b(?:property|name)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs)
    const key = (nameMatch?.[1] ?? nameMatch?.[2] ?? nameMatch?.[3] ?? '').trim().toLowerCase()
    if (key !== 'og:title' && key !== 'twitter:title') continue
    const contentMatch = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs)
    const raw = contentMatch?.[1] ?? contentMatch?.[2] ?? contentMatch?.[3]
    if (!raw) continue
    const text = decodeEntities(raw).replace(/\s+/g, ' ').trim()
    if (text) return text
  }
  return undefined
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, body: string) => {
    if (body.startsWith('#')) {
      const hex = body[1] === 'x' || body[1] === 'X'
      const code = Number.parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10)
      const valid = Number.isFinite(code) && code > 0 && code <= 0x10ffff
      return valid ? String.fromCodePoint(code) : match
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match
  })
}

/** Collapses the indentation and blank lines the source was formatted with. */
function tidy(text: string): string {
  return text
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line !== '')
    .join('\n')
}
