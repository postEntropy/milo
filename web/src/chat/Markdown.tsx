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

const STREAM_TOKEN_CLASS = 'stream-token'

function isStreamToken(node: Node): node is HTMLSpanElement {
  return (
    node.nodeType === Node.ELEMENT_NODE &&
    (node as Element).tagName === 'SPAN' &&
    (node as Element).classList.contains(STREAM_TOKEN_CLASS)
  )
}

function isPortalNode(node: Node, parentTag: string): boolean {
  return (
    parentTag === 'PRE' &&
    node.nodeType === Node.ELEMENT_NODE &&
    (node as Element).classList.contains('code-block-head')
  )
}

function syncElementAttributes(target: Element, source: Element): void {
  const hadToken = target.classList.contains(STREAM_TOKEN_CLASS)
  for (const attr of Array.from(target.attributes)) {
    if (!source.hasAttribute(attr.name)) target.removeAttribute(attr.name)
  }
  for (const attr of Array.from(source.attributes)) {
    if (target.getAttribute(attr.name) !== attr.value) target.setAttribute(attr.name, attr.value)
  }
  if (hadToken) target.classList.add(STREAM_TOKEN_CLASS)
}

function appendStreamNode(parent: Node, node: Node): void {
  if (node.nodeType === Node.TEXT_NODE) {
    const text = node.nodeValue ?? ''
    if (text === '') return
    const span = document.createElement('span')
    span.className = STREAM_TOKEN_CLASS
    span.textContent = text
    parent.appendChild(span)
    return
  }
  if (node.nodeType === Node.ELEMENT_NODE) {
    const clone = node.cloneNode(true) as Element
    clone.classList.add(STREAM_TOKEN_CLASS)
    parent.appendChild(clone)
    return
  }
  parent.appendChild(node.cloneNode(true))
}

function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length)
  let index = 0
  while (index < limit && a.charCodeAt(index) === b.charCodeAt(index)) index += 1
  if (index > 0 && index < limit) {
    const code = a.charCodeAt(index - 1)
    if (code >= 0xd800 && code <= 0xdbff) index -= 1
  }
  return index
}

function patchChildren(parent: Element, nextParent: Element): void {
  const parentTag = parent.tagName
  const existing = Array.from(parent.childNodes).filter((node) => !isPortalNode(node, parentTag))
  const nextNodes = Array.from(nextParent.childNodes)

  let ei = 0
  let ni = 0

  while (ni < nextNodes.length) {
    const nextNode = nextNodes[ni]!

    if (nextNode.nodeType === Node.TEXT_NODE) {
      const nextText = nextNode.nodeValue ?? ''
      const run: ChildNode[] = []
      let oldText = ''
      while (ei + run.length < existing.length) {
        const candidate = existing[ei + run.length]!
        if (candidate.nodeType === Node.TEXT_NODE || isStreamToken(candidate)) {
          run.push(candidate as ChildNode)
          oldText += candidate.textContent ?? ''
        } else {
          break
        }
      }
      if (run.length === 0) break

      ei += run.length
      if (nextText === oldText) {
        ni += 1
        continue
      }

      const anchor = run[run.length - 1]!.nextSibling
      if (nextText.startsWith(oldText)) {
        const suffix = nextText.slice(oldText.length)
        if (suffix !== '') {
          const span = document.createElement('span')
          span.className = STREAM_TOKEN_CLASS
          span.textContent = suffix
          parent.insertBefore(span, anchor)
        }
        ni += 1
        continue
      }

      const prefixLen = commonPrefixLength(oldText, nextText)
      for (const node of run) parent.removeChild(node)
      if (prefixLen > 0) {
        parent.insertBefore(document.createTextNode(nextText.slice(0, prefixLen)), anchor)
      }
      const tail = nextText.slice(prefixLen)
      if (tail !== '') {
        const span = document.createElement('span')
        span.className = STREAM_TOKEN_CLASS
        span.textContent = tail
        parent.insertBefore(span, anchor)
      }
      ni += 1
      continue
    }

    if (nextNode.nodeType === Node.ELEMENT_NODE) {
      if (ei >= existing.length) break
      const curNode = existing[ei]!
      if (curNode.nodeType !== Node.ELEMENT_NODE || isStreamToken(curNode)) break
      const curEl = curNode as Element
      const nextEl = nextNode as Element
      if (curEl.tagName !== nextEl.tagName) break
      syncElementAttributes(curEl, nextEl)
      patchChildren(curEl, nextEl)
      ei += 1
      ni += 1
      continue
    }

    break
  }

  for (let index = ei; index < existing.length; index += 1) {
    parent.removeChild(existing[index]!)
  }
  const portalAnchor = parentTag === 'PRE'
    ? Array.from(parent.childNodes).find((node) => isPortalNode(node, parentTag)) ?? null
    : null
  for (let index = ni; index < nextNodes.length; index += 1) {
    if (portalAnchor) {
      const fragment = document.createDocumentFragment()
      appendStreamNode(fragment, nextNodes[index]!)
      parent.insertBefore(fragment, portalAnchor)
    } else {
      appendStreamNode(parent, nextNodes[index]!)
    }
  }
}

/**
 * Updates a streaming block incrementally so existing nodes keep their ongoing
 * animations and only newly arrived text/elements fade in softly.
 */
function patchStreamingHtml(target: HTMLElement, nextHtml: string): void {
  const template = document.createElement('template')
  template.innerHTML = nextHtml
  patchChildren(target, template.content as unknown as Element)
}

const MarkdownBlock = memo(function MarkdownBlock({ raw, streaming = false }: { raw: string; streaming?: boolean }) {
  const html = useMemo(() => renderMarkdownHtml(raw), [raw])
  const container = useRef<HTMLDivElement>(null)
  const renderedHtml = useRef<string | null>(null)
  const [blocks, setBlocks] = useState<HTMLElement[]>([])
  const empty = html.trim() === ''

  useLayoutEffect(() => {
    const el = container.current
    if (!el || empty) {
      renderedHtml.current = null
      return
    }
    if (renderedHtml.current !== html) {
      if (streaming && renderedHtml.current !== null) {
        patchStreamingHtml(el, html)
      } else {
        el.innerHTML = html
      }
      renderedHtml.current = html
    }
    // Skip DOM queries and extra state churn for blocks without fenced code.
    if (!html.includes('<pre')) {
      setBlocks((current) => (current.length === 0 ? current : []))
      return
    }
    const nextBlocks = Array.from(el.querySelectorAll<HTMLElement>('pre'))
    setBlocks((current) => (
      current.length === nextBlocks.length && current.every((item, index) => item === nextBlocks[index])
        ? current
        : nextBlocks
    ))
  }, [html, empty, streaming])

  if (empty) return null

  return <>
    <div ref={container} className="message-prose-block" />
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
export const Markdown = memo(function Markdown({ text, streaming = false }: { text: string; streaming?: boolean }) {
  const blocks = useMemo(() => splitMarkdownBlocks(text), [text])
  return <div className="message-prose">
    {blocks.map((block, index) => (
      <MarkdownBlock
        key={block.key}
        raw={block.raw}
        streaming={streaming && index === blocks.length - 1}
      />
    ))}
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
