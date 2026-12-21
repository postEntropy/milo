import { describe, expect, it } from 'vitest'
import {
  DESCRIBE_SOURCE,
  OBSERVER_SOURCE,
  formatElement,
  formatSnapshot,
  isPageGoneError,
  matchesElementQuery,
  mergeObservations,
  observeExpression,
  pageReplaced,
  refExpression,
  refFromEarlierLook,
  refGone,
  type FrameObservation,
  type Observation,
} from '../src/core/browser/observer.js'

const element = (ref: string, role: string, name: string, state = '', sensitive: string | null = null) => ({
  ref,
  role,
  name,
  state,
  sensitive,
})

const frame = (over: Partial<FrameObservation> = {}): FrameObservation => ({
  url: 'https://example.com/',
  title: 'Example',
  heading: 'Hello',
  text: 'Some words about the page.',
  textTruncated: false,
  frame: 'main',
  elements: [element('r1', 'link', 'More')],
  more: false,
  ...over,
})

describe('formatElement', () => {
  it('reads as ref, role, name, state', () => {
    expect(formatElement(element('r7', 'button', 'Sign in', 'disabled'))).toBe(
      'r7   button    "Sign in"  [disabled]',
    )
  })

  it('says nothing about a state an element does not have', () => {
    expect(formatElement(element('r1', 'link', 'Home'))).toBe('r1   link      "Home"')
  })

  it('marks a field Milo will not fill, where the model can see it', () => {
    expect(formatElement(element('r9', 'textbox', 'Password', '', 'password'))).toContain(
      '<password field — Milo does not fill this>',
    )
  })

  it('strips leaked values from sensitive element state while keeping safe tokens', () => {
    const formatted = formatElement(
      element('r9', 'textbox', 'OTP', 'required, value="000123", filled, secret-extra', 'credential'),
    )
    expect(formatted).toContain('[required, filled]')
    expect(formatted).not.toContain('000123')
    expect(formatted).not.toContain('value=')
    expect(formatted).not.toContain('secret-extra')
    expect(formatted).toContain('<credential field — Milo does not fill this>')
  })

  it('never leaks sensitive values from OBSERVER_SOURCE or DESCRIBE_SOURCE into state or name', () => {
    function makeInput(attrs: Record<string, string>, value: string) {
      return {
        nodeType: 1,
        tagName: 'INPUT',
        hidden: false,
        disabled: false,
        readOnly: false,
        required: attrs.required === 'true',
        checked: false,
        multiple: false,
        value,
        innerText: '',
        textContent: '',
        labels: [],
        shadowRoot: null,
        getAttribute: (k: string) => attrs[k] ?? null,
        getClientRects: () => [{ width: 100, height: 24 }],
        matches: () => true,
        querySelectorAll: () => [],
      }
    }

    const pwd = makeInput({ type: 'password', 'aria-label': 'Password' }, 'fict-pass-9999')
    const otp = makeInput({ type: 'text', autocomplete: 'one-time-code' }, '000123')
    const card = makeInput({ type: 'text', autocomplete: 'billing cc-number', 'aria-label': 'Card' }, '4111-1111-1111-1111')
    const normal = makeInput({ type: 'text', 'aria-label': 'Search' }, 'hello world')

    const origDocument = (globalThis as { document?: unknown }).document
    const origGetComputedStyle = (globalThis as { getComputedStyle?: unknown }).getComputedStyle
    const origLocation = (globalThis as { location?: unknown }).location
    try {
      ;(globalThis as { document?: unknown }).document = {
        title: 'Form',
        body: {
          innerText: 'Form',
          querySelectorAll: () => [pwd, otp, card, normal],
        },
        querySelector: () => null,
        getElementById: () => null,
      }
      ;(globalThis as { getComputedStyle?: unknown }).getComputedStyle = () => ({
        visibility: 'visible',
        display: 'block',
        opacity: '1',
      })
      ;(globalThis as { location?: unknown }).location = { href: 'https://example.com/login' }

      const run = new Function(`return (${OBSERVER_SOURCE})('main', 0, 'n1')`)
      const obs = run() as FrameObservation
      const text = formatSnapshot(mergeObservations([{ ...obs, frame: 'main', more: false }]))
      expect(text).not.toContain('fict-pass-9999')
      expect(text).not.toContain('000123')
      expect(text).not.toContain('4111-1111-1111-1111')
      expect(obs.elements[0]?.state).toBe('filled')
      expect(obs.elements[1]?.state).toBe('filled')
      expect(obs.elements[1]?.name).toBe('')
      expect(obs.elements[2]?.state).toBe('filled')
      expect(obs.elements[3]?.state).toBe('value="hello world"')
    } finally {
      ;(globalThis as { document?: unknown }).document = origDocument
      ;(globalThis as { getComputedStyle?: unknown }).getComputedStyle = origGetComputedStyle
      ;(globalThis as { location?: unknown }).location = origLocation
    }
  })

  it('keeps the columns aligned across different role lengths', () => {
    const lines = [
      formatElement(element('r1', 'link', 'A')),
      formatElement(element('r2', 'checkbox', 'B')),
    ]
    expect(lines[0]!.indexOf('"A"')).toBe(lines[1]!.indexOf('"B"'))
  })

  it('always keeps at least one space between a long ref and the role', () => {
    expect(formatElement(element('r1002', 'link', 'Product'))).toBe('r1002 link      "Product"')
  })
})

describe('matchesElementQuery and observer filtering', () => {
  it('matches case-insensitive substrings and pipe-separated alternation across name, role, and state', () => {
    const el = element('r1', 'link', 'Wireless Mouse', 'expanded')
    expect(matchesElementQuery(el)).toBe(true)
    expect(matchesElementQuery(el, 'mouse')).toBe(true)
    expect(matchesElementQuery(el, 'button|EXPANDED')).toBe(true)
    expect(matchesElementQuery(el, 'keyboard|checkbox')).toBe(false)
  })

  it('filters elements in OBSERVER_SOURCE before applying the 120-element cap', () => {
    const makeLink = (label: string) => ({
      nodeType: 1,
      tagName: 'A',
      hidden: false,
      disabled: false,
      readOnly: false,
      required: false,
      checked: false,
      multiple: false,
      innerText: label,
      textContent: label,
      labels: [],
      shadowRoot: null,
      getAttribute: (k: string) => (k === 'href' ? '/x' : null),
      getClientRects: () => [{ width: 80, height: 20 }],
      matches: () => true,
      querySelectorAll: () => [],
    })
    const nodes = [
      ...Array.from({ length: 130 }, (_, i) => makeLink(`Filter ${i}`)),
      makeLink('Target Product'),
    ]

    const origDocument = (globalThis as { document?: unknown }).document
    const origGetComputedStyle = (globalThis as { getComputedStyle?: unknown }).getComputedStyle
    const origLocation = (globalThis as { location?: unknown }).location
    try {
      ;(globalThis as { document?: unknown }).document = {
        title: 'Store',
        body: { innerText: 'Store', querySelectorAll: () => nodes },
        querySelector: () => null,
        getElementById: () => null,
      }
      ;(globalThis as { getComputedStyle?: unknown }).getComputedStyle = () => ({
        visibility: 'visible',
        display: 'block',
        opacity: '1',
      })
      ;(globalThis as { location?: unknown }).location = { href: 'https://store.example/' }

      const expression = observeExpression('main', 0, 'n1', 'target product')
      const obs = new Function(`return ${expression}`)() as FrameObservation
      expect(obs.elements.map((e) => e.name)).toEqual(['Target Product'])
      expect(obs.more).toBe(false)
    } finally {
      ;(globalThis as { document?: unknown }).document = origDocument
      ;(globalThis as { getComputedStyle?: unknown }).getComputedStyle = origGetComputedStyle
      ;(globalThis as { location?: unknown }).location = origLocation
    }
  })
})

describe('formatSnapshot', () => {
  it('leads with where the page is, then the elements', () => {
    const text = formatSnapshot(mergeObservations([frame()]))
    const lines = text.split('\n')
    expect(lines[0]).toBe('https://example.com/ — "Example"')
    expect(lines[1]).toBe('h1: Hello')
    expect(lines).toContain('r1   link      "More"')
  })

  it('says so when there is nothing to act on', () => {
    expect(formatSnapshot(mergeObservations([frame({ elements: [] })]))).toContain(
      '(no interactive elements on this page)',
    )
  })

  it('says when the list was cut, so a missing element is not read as absent', () => {
    const text = formatSnapshot(mergeObservations([frame({ more: true })]))
    expect(text).toContain('only the first 1 elements are shown')
    // The list is built from the whole document, not from the window, so a hint
    // to scroll promised a remedy that could not work: a session spent its steps
    // scrolling and pressing Tab at a page whose list the sentence said was short.
    expect(text).toContain('scrolling adds nothing')
    expect(text).not.toContain('scroll or use mode')
  })

  it('names a frame it could not read, rather than going quiet about it', () => {
    const text = formatSnapshot(mergeObservations([frame()], ['frame 2: script error']))
    expect(text).toContain('(could not read: frame 2: script error)')
  })

  it('says a page nobody could read could not be read, not that it is empty', () => {
    const text = formatSnapshot(mergeObservations([], ['main: Cannot find context with specified id']))
    expect(text).toContain('(could not read the page: main: Cannot find context with specified id)')
    expect(text).not.toContain('no interactive elements')
  })

  it('marks text that was cut for length', () => {
    const text = formatSnapshot(mergeObservations([frame({ text: 'a'.repeat(400), textTruncated: true })]))
    expect(text).toContain(`${'a'.repeat(400)}…`)
  })
})

describe('mergeObservations', () => {
  it('stitches the frames into one list, in order', () => {
    const merged = mergeObservations([
      frame({ elements: [element('r1', 'link', 'One')] }),
      frame({ frame: 'frame 2', elements: [element('r2', 'button', 'Two')], heading: '' }),
    ])
    expect(merged.elements.map((entry) => entry.ref)).toEqual(['r1', 'r2'])
    // The first frame owns the page's identity; a later one has no say.
    expect(merged.url).toBe('https://example.com/')
    expect(merged.heading).toBe('Hello')
  })

  it('carries "more" up from any frame, not just the first', () => {
    const merged = mergeObservations([frame(), frame({ frame: 'frame 2', more: true })])
    expect(merged.more).toBe(true)
  })

  it('survives a page with no frames at all', () => {
    const merged = mergeObservations([])
    expect(merged).toMatchObject<Partial<Observation>>({ url: '', title: '', elements: [] })
  })

  it('reads a page whose frame answered as read, even with nothing to act on', () => {
    expect(mergeObservations([frame({ elements: [] })]).read).toBe(true)
  })

  it('reports a page no frame answered as unread rather than empty', () => {
    expect(mergeObservations([], ['main: Session with given id not found.']).read).toBe(false)
  })
})

describe('the expressions sent to the page', () => {
  it('bakes every placeholder into both functions, so neither dies in the page', () => {
    // A token that survives into the page is a `ReferenceError` in a script
    // nobody can see, and the only symptom is a page with an element missing
    // from its list — or no list at all.
    expect(OBSERVER_SOURCE).not.toMatch(/__[A-Z_]+__/)
    expect(DESCRIBE_SOURCE).not.toMatch(/__[A-Z_]+__/)
  })

  it('passes the frame, the starting ref number and the observation it belongs to', () => {
    const expression = observeExpression('main', 20, 'nonce-1')
    expect(expression).toContain('"main"')
    expect(expression).toContain(', 20, ')
    expect(expression).toContain('"nonce-1"')
  })

  it('looks a ref up under the observation that minted it', () => {
    expect(refExpression('nonce-1', 'r7')).toBe('globalThis.__miloRefs["nonce-1:r7"]')
  })

  it('quotes the nonce, so a ref cannot be read as anything but a key', () => {
    expect(refExpression('a"b', 'r1')).toBe('globalThis.__miloRefs["a\\"b:r1"]')
  })
})

describe('saying why a ref could not be used', () => {
  it('never reports a replaced page as a ref from an earlier look', () => {
    const earlier = refFromEarlierLook('r7')
    const replaced = pageReplaced()
    expect(earlier).toContain('r7')
    expect(earlier).not.toBe(replaced)
    // Looking again is the remedy for one of these and useless for the other,
    // which is the whole reason they are two messages.
    expect(replaced).toContain('replaced itself')
    expect(replaced).not.toContain('r7')
  })

  it('tells an element that went away apart from a ref out of date', () => {
    expect(refGone('r7')).not.toBe(refFromEarlierLook('r7'))
    expect(refGone('r7')).toContain('is not there any more')
  })

  it('recognises Chrome saying the frame is gone, and only that', () => {
    expect(isPageGoneError(new Error('Cannot find context with specified id'))).toBe(true)
    expect(isPageGoneError(new Error('Session with given id not found.'))).toBe(true)
    expect(isPageGoneError(new Error('r659 is from an earlier look at the page'))).toBe(false)
  })
})
