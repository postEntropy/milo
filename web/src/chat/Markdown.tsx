import DOMPurify from 'dompurify'
import { marked, type Tokens } from 'marked'
import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useCopy } from '../lib/clipboard.js'
import { Icon } from '../ui/Icons.js'
import { codeHtml } from '../ui/Code.js'

marked.setOptions({ breaks: true, gfm: true })

/**
 * A fenced block is coloured as it is parsed, out of the runs the core lexer reads from it —
 * the phone colours the same fence with that lexer's Swift port. The fence's tag names the
 * language and is not drawn or kept: on this surface it was only ever the highlighter's own
 * input, and by the time the block is drawn the reading has happened.
 */
marked.use({
  renderer: {
    code({ text, lang }: Tokens.Code): string {
      const code = trimFenceEdges(text)
      // A fence with nothing in it is dropped below rather than drawn as an empty box, and it
      // is handed over in the same shape so that rule keeps holding.
      if (code === '') return '<pre><code></code></pre>\n'
      const tag = lang?.trim().split(/\s+/)[0]
      const attr = tag ? ` data-lang="${tag.replace(/"/g, '&quot;')}"` : ''
      return `<pre${attr}><code>${codeHtml(code, tag)}</code></pre>\n`
    },
  },
})

/**
 * The edges of a fence are not content: a blank line the model left at either end would be
 * drawn as a row of nothing under the code, since the block carries its own padding. The
 * phone's own parser drops the same edges (`Support/Prose.swift`).
 */
function trimFenceEdges(text: string): string {
  const lines = text.split('\n')
  let start = 0
  let end = lines.length
  while (start < end && lines[start]!.trim() === '') start += 1
  while (end > start && lines[end - 1]!.trim() === '') end -= 1
  return lines.slice(start, end).join('\n')
}

function renderMarkdownHtml(text: string): string {
  // A link in an answer leads away from the conversation, so it opens in its own
  // tab instead of navigating the app out from under itself. Added and taken back
  // around this one call, as the mail body's own hardening is.
  const away = (node: Element): void => {
    const href = node.tagName === 'A' ? node.getAttribute('href') : null
    if (href === null || href.startsWith('#')) return
    node.setAttribute('target', '_blank')
    node.setAttribute('rel', 'noreferrer noopener')
  }
  DOMPurify.addHook('afterSanitizeAttributes', away)
  let clean: string
  try {
    clean = DOMPurify.sanitize(marked.parse(text) as string, {
      USE_PROFILES: { html: true },
      ADD_ATTR: ['target', 'rel', 'data-lang'],
    })
  } finally {
    DOMPurify.removeHook('afterSanitizeAttributes', away)
  }
  // A fence the model closes with nothing inside it would draw as an empty box, since
  // the block carries its own padding — drop it instead of painting the gap.
  return clean
    .replace(/<pre[^>]*><code[^>]*>\s*<\/code><\/pre>/g, '')
    .replace(/<table>/g, '<div class="prose-table"><table>')
    .replace(/<\/table>/g, '</table></div>')
}

function splitMarkdownBlocks(text: string): Array<{ key: number; raw: string }> {
  if (text.trim() === '') return []
  const tokens = marked.lexer(text)
  // Reference-style links can span blocks, so keep the whole message together when present.
  if (Object.keys(tokens.links).length > 0) return [{ key: 0, raw: text }]
  const blocks: Array<{ key: number; raw: string }> = []
  let offset = 0
  for (const token of tokens) {
    if (token.type !== 'space') blocks.push({ key: offset, raw: token.raw })
    offset += token.raw.length
  }
  return blocks.length > 1 ? blocks : [{ key: 0, raw: text }]
}

const MarkdownBlock = memo(function MarkdownBlock({ raw }: { raw: string }) {
  const html = useMemo(() => renderMarkdownHtml(raw), [raw])
  const container = useRef<HTMLDivElement>(null)
  const [blocks, setBlocks] = useState<HTMLElement[]>([])
  useLayoutEffect(() => {
    // React has written `html` into the container by the time this runs; skip
    // DOM queries and extra state churn for blocks without fenced code.
    if (!html.includes('<pre')) {
      setBlocks((current) => (current.length === 0 ? current : []))
      return
    }
    setBlocks(Array.from(container.current?.querySelectorAll<HTMLElement>('pre') ?? []))
  }, [html])

  if (html.trim() === '') return null

  return <>
    {/* biome-ignore lint/security/noDangerouslySetInnerHtml: the HTML is produced by marked and sanitized with DOMPurify above. */}
    <div ref={container} className="message-prose-block" dangerouslySetInnerHTML={{ __html: html }} />
    {blocks.map((block, index) => createPortal(
      <CodeHead lang={block.dataset.lang} code={block.querySelector('code')?.textContent ?? ''} />,
      block,
      index,
    ))}
  </>
})

/**
 * The answer as it renders in the browser. Split into top-level blocks and
 * memoized per block so a streaming reply only re-parses and re-sanitizes the
 * trailing block instead of tearing down completed paragraphs and code blocks
 * on every frame.
 */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const blocks = useMemo(() => splitMarkdownBlocks(text), [text])
  return <div className="message-prose">
    {blocks.map((block) => <MarkdownBlock key={block.key} raw={block.raw} />)}
  </div>
})

function CodeHead({ lang, code }: { lang?: string; code: string }) {
  const { state, copy } = useCopy(code)
  const label = state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed — select the code and copy it by hand' : 'Copy code'
  return <div className="code-block-head">
    <span className="code-lang">{lang ?? ''}</span>
    <button className={`code-copy-btn${state === 'failed' ? ' failed' : ''}`} type="button" title={label} aria-label={label} onClick={copy}>
      <Icon name={state === 'copied' ? 'check' : 'copy'} size={15} />
      {state === 'failed' && <span>Copy failed</span>}
    </button>
  </div>
}
