(() => {
  if (globalThis.__miloContentLoaded) return
  globalThis.__miloContentLoaded = true

  const api = globalThis.browser ?? globalThis.chrome
  const MAX_ELEMENTS = 120
  const MAX_VISITED = 8000
  const NAME_LIMIT = 60
  const TEXT_LIMIT = 400
  const FULL_TEXT_LIMIT = 40000
  const SELECTOR =
    'a[href],button,input,select,textarea,summary,[role],[contenteditable=""],[contenteditable="true"],[onclick],[tabindex]:not([tabindex="-1"])'

  /** @type {Map<string, Element>} */
  let registry = new Map()
  let activeNonce = ''

  function flatten(text) {
    return (text || '').replace(/\s+/g, ' ').trim()
  }

  function visible(el) {
    if (el.hidden) return false
    const rects = el.getClientRects()
    if (rects.length === 0) return false
    const style = getComputedStyle(el)
    if (style.visibility === 'hidden' || style.display === 'none') return false
    if (style.opacity === '0') return false
    return true
  }

  function roleOf(el) {
    const explicit = el.getAttribute('role')
    if (explicit?.trim()) return explicit.trim()
    const tag = el.tagName.toLowerCase()
    if (tag === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase()
      if (type === 'checkbox') return 'checkbox'
      if (type === 'radio') return 'radio'
      if (type === 'submit' || type === 'button' || type === 'reset' || type === 'image') return 'button'
      if (type === 'hidden') return 'hidden'
      if (type === 'file') return 'file'
      return 'textbox'
    }
    if (tag === 'a') return 'link'
    if (tag === 'button') return 'button'
    if (tag === 'select') return el.multiple ? 'listbox' : 'combobox'
    if (tag === 'textarea') return 'textbox'
    if (tag === 'summary') return 'button'
    if (tag === 'img') return 'img'
    return tag
  }

  function nameOf(el, sensitive) {
    const aria = el.getAttribute('aria-label')
    if (aria?.trim()) return aria

    const labelledBy = el.getAttribute('aria-labelledby')
    if (labelledBy) {
      const parts = labelledBy
        .split(/\s+/)
        .map((id) => {
          const node = document.getElementById(id)
          return node ? node.innerText || node.textContent || '' : ''
        })
        .join(' ')
      if (parts.trim()) return parts
    }

    if (el.labels?.length) {
      let text = ''
      for (let i = 0; i < el.labels.length; i += 1) {
        text += ` ${el.labels[i].innerText || el.labels[i].textContent || ''}`
      }
      if (text.trim()) return text
    }

    const tag = el.tagName.toLowerCase()
    if (tag === 'img' || tag === 'input') {
      const alt = el.getAttribute('alt')
      if (alt?.trim()) return alt
    }

    if (tag === 'input' || tag === 'textarea') {
      const placeholder = el.getAttribute('placeholder')
      if (placeholder?.trim()) return placeholder
    }

    const inner = el.innerText || el.textContent || ''
    if (!sensitive && inner.trim()) return inner
    if (!sensitive && typeof el.value === 'string' && el.value.trim()) return el.value

    const title = el.getAttribute('title')
    if (title?.trim()) return title
    if (!sensitive) {
      const value = el.getAttribute('value')
      if (value?.trim()) return value
    }
    return ''
  }

  function sensitiveOf(el) {
    const type = (el.getAttribute('type') || '').toLowerCase()
    if (type === 'password') return 'password'
    const auto = (el.getAttribute('autocomplete') || '').toLowerCase().trim()
    if (auto?.split(/\s+/).some((token) => /^(cc-|new-password$|current-password$|one-time-code$)/.test(token))) {
      return 'credential'
    }
    const hint = `${el.getAttribute('name') || ''} ${el.getAttribute('id') || ''}`.toLowerCase()
    if (/(^|[^a-z])(password|passwd|pwd|otp|totp|cvv|cvc|iban|cardnumber|card-number|securitycode|security-code|secret)([^a-z]|$)/.test(hint)) {
      return 'credential'
    }
    return null
  }

  function stateOf(el, role, sensitive) {
    const bits = []
    if (el.disabled) bits.push('disabled')
    if (el.readOnly) bits.push('readonly')
    if (el.required) bits.push('required')
    if (role === 'checkbox' || role === 'radio') bits.push(el.checked ? 'checked' : 'unchecked')
    if (el.tagName === 'OPTION' && el.selected) bits.push('selected')
    const expanded = el.getAttribute('aria-expanded')
    if (expanded === 'true') bits.push('expanded')
    else if (expanded === 'false') bits.push('collapsed')
    const checked = el.getAttribute('aria-checked')
    if (checked === 'true' || checked === 'false') bits.push(checked === 'true' ? 'checked' : 'unchecked')
    if (el.multiple) bits.push('multiple')
    if (role === 'textbox' || role === 'combobox') {
      if (typeof el.value === 'string' && el.value.trim()) {
        bits.push(sensitive ? 'filled' : `value="${el.value.trim().slice(0, 40)}"`)
      }
    }
    return bits.join(', ')
  }

  function labelOf(el, _role, sensitive) {
    const name = flatten(nameOf(el, sensitive))
    return name.length > NAME_LIMIT ? `${name.slice(0, NAME_LIMIT - 1)}…` : name
  }

  function takeSnapshot(base = 0, nonce = String(Date.now()), query = '') {
    let seen = 0
    const found = []
    const nextRegistry = new Map()
    const terms =
      typeof query === 'string' && query.trim()
        ? query
            .split('|')
            .map((t) => t.trim().toLowerCase())
            .filter(Boolean)
        : []

    function matchesQuery(role, name, state) {
      if (terms.length === 0) return true
      const haystack = `${name} ${role} ${state}`.toLowerCase()
      return terms.some((term) => haystack.includes(term))
    }

    function walk(root) {
      let all
      try {
        all = root.querySelectorAll('*')
      } catch {
        return
      }
      for (let i = 0; i < all.length; i += 1) {
        if (seen >= MAX_VISITED || found.length >= MAX_ELEMENTS) return
        seen += 1
        const el = all[i]
        let matches = false
        try {
          matches = el.matches(SELECTOR)
        } catch {
          matches = false
        }
        if (matches && visible(el)) {
          const role = roleOf(el)
          if (role !== 'hidden') {
            const sensitive = sensitiveOf(el)
            const state = stateOf(el, role, sensitive)
            const name = labelOf(el, role, sensitive)
            if (matchesQuery(role, name, state)) {
              found.push({ el, role, name, state, sensitive })
            }
          }
        }
        if (el.shadowRoot) walk(el.shadowRoot)
      }
    }

    if (document.body) walk(document.body)

    const elements = []
    for (let i = 0; i < found.length; i += 1) {
      const ref = `r${base + i + 1}`
      nextRegistry.set(`${nonce}:${ref}`, found[i].el)
      elements.push({
        ref,
        role: found[i].role,
        name: found[i].name,
        state: found[i].state,
        sensitive: found[i].sensitive,
      })
    }

    registry = nextRegistry
    activeNonce = nonce

    const body = document.body ? document.body.innerText || '' : ''
    const flat = body.replace(/\s+/g, ' ').trim()
    const headingNode = document.querySelector('h1')
    const heading = headingNode ? flatten(headingNode.innerText || headingNode.textContent || '') : ''

    return {
      url: location.href,
      title: document.title,
      heading,
      text: flat.slice(0, TEXT_LIMIT),
      textTruncated: flat.length > TEXT_LIMIT,
      elements,
      more: found.length >= MAX_ELEMENTS,
      unread: [],
      read: true,
    }
  }

  function readPageText(offset = 0, limit = FULL_TEXT_LIMIT) {
    const body = document.body ? document.body.innerText || '' : ''
    const text = body.replace(/\n{3,}/g, '\n\n').trim()
    const safeOffset = Math.max(0, Math.floor(Number(offset) || 0))
    const safeLimit = Math.min(Math.max(1, Math.floor(Number(limit) || FULL_TEXT_LIMIT)), FULL_TEXT_LIMIT)
    const slice = text.slice(safeOffset, safeOffset + safeLimit)
    return {
      url: location.href,
      title: document.title,
      text: slice,
      total: text.length,
      offset: safeOffset,
      truncated: safeOffset + slice.length < text.length,
    }
  }

  function resolveRef(nonce, ref) {
    if (!ref) throw new Error('an action on an element needs the ref the last look gave it')
    if (nonce !== activeNonce) {
      throw new Error(`${ref} is from an earlier look at the page and is no longer valid — a ref works only for the newest look, and every action returns one.`)
    }
    const el = registry.get(`${nonce}:${ref}`)
    if (!el) {
      throw new Error(`${ref} is from an earlier look at the page and is no longer valid — a ref works only for the newest look, and every action returns one.`)
    }
    if (!el.isConnected) {
      throw new Error(`${ref} was on the page when the newest look was taken and is not there any more — the page changed under you. Take a fresh look and use the refs it gives you.`)
    }
    return el
  }

  function elementCenter(el) {
    const rect = el.getBoundingClientRect()
    return {
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
    }
  }

  function setNativeValue(el, value) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value')
    if (descriptor?.set) descriptor.set.call(el, value)
    else el.value = value
  }

  function firePointerClick(el, detail = 1) {
    const { x, y } = elementCenter(el)
    const init = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, button: 0, detail }
    try {
      el.dispatchEvent(new PointerEvent('pointerdown', { ...init, pointerType: 'mouse', isPrimary: true }))
    } catch {
      // Some older test environments lack PointerEvent.
    }
    el.dispatchEvent(new MouseEvent('mousedown', init))
    try {
      el.dispatchEvent(new PointerEvent('pointerup', { ...init, pointerType: 'mouse', isPrimary: true }))
    } catch {
      // Ignore missing PointerEvent constructor.
    }
    el.dispatchEvent(new MouseEvent('mouseup', init))
  }

  function performScroll(el, direction) {
    const target = el && (el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth) ? el : null
    if (target) {
      if (direction === 'top') target.scrollTop = 0
      else if (direction === 'bottom') target.scrollTop = target.scrollHeight
      else if (direction === 'up') target.scrollTop -= Math.max(120, Math.round(target.clientHeight * 0.8))
      else target.scrollTop += Math.max(120, Math.round(target.clientHeight * 0.8))
      return
    }
    if (direction === 'top') window.scrollTo({ top: 0, behavior: 'instant' })
    else if (direction === 'bottom') window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' })
    else if (direction === 'up') window.scrollBy({ top: -Math.max(200, Math.round(window.innerHeight * 0.8)), behavior: 'instant' })
    else window.scrollBy({ top: Math.max(200, Math.round(window.innerHeight * 0.8)), behavior: 'instant' })
  }

  function performSelect(el, wanted) {
    if (el.tagName !== 'SELECT') {
      throw new Error('select can only be used on a <select> element')
    }
    const query = wanted.trim().toLowerCase()
    const options = Array.from(el.options)
    const match =
      options.find((opt) => opt.value === wanted || flatten(opt.textContent) === wanted.trim()) ||
      options.find((opt) => opt.value.toLowerCase() === query || flatten(opt.textContent).toLowerCase() === query) ||
      options.find((opt) => flatten(opt.textContent).toLowerCase().includes(query))
    if (!match) return false
    el.value = match.value
    match.selected = true
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  }

  function performPress(target, key) {
    const code =
      key.length === 1
        ? `Key${key.toUpperCase()}`
        : key === 'Enter'
          ? 'Enter'
          : key === 'Tab'
            ? 'Tab'
            : key === 'Escape'
              ? 'Escape'
              : key
    const init = { key, code, bubbles: true, cancelable: true, view: window }
    const notCancelled = target.dispatchEvent(new KeyboardEvent('keydown', init))
    if (key === 'Enter' || key.length === 1) {
      target.dispatchEvent(new KeyboardEvent('keypress', init))
    }
    target.dispatchEvent(new KeyboardEvent('keyup', init))

    if (notCancelled && key === 'Enter' && target.form && typeof target.form.requestSubmit === 'function') {
      const submitter = target.form.querySelector('button[type="submit"], input[type="submit"], button:not([type])')
      if (submitter && !submitter.disabled) target.form.requestSubmit(submitter)
      else target.form.requestSubmit()
    }
  }

  function performAction(nonce, request) {
    if (!request || typeof request.action !== 'string') {
      throw new Error('invalid action request')
    }

    if (request.action === 'upload') {
      throw new Error("File upload is not supported in a lent browser tab because content scripts cannot assign local file paths to <input type=\"file\">.")
    }

    if (request.action === 'scroll') {
      const el = request.ref ? resolveRef(nonce, request.ref) : null
      performScroll(el, request.direction || 'down')
      return { note: `scrolled ${request.direction || 'down'}` }
    }

    if (request.action === 'press' && !request.ref) {
      const target = document.activeElement instanceof Element ? document.activeElement : document.body
      performPress(target, request.key)
      return { note: `pressed ${request.key}` }
    }

    const el = resolveRef(nonce, request.ref)

    switch (request.action) {
      case 'click': {
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
        if (typeof el.focus === 'function') el.focus({ preventScroll: true })
        firePointerClick(el, 1)
        if (typeof el.click === 'function') {
          el.click()
        } else {
          const { x, y } = elementCenter(el)
          el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, button: 0, detail: 1 }))
        }
        return { note: `clicked ${request.ref}` }
      }
      case 'double_click': {
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
        if (typeof el.focus === 'function') el.focus({ preventScroll: true })
        firePointerClick(el, 1)
        if (typeof el.click === 'function') el.click()
        firePointerClick(el, 2)
        if (typeof el.click === 'function') el.click()
        const { x, y } = elementCenter(el)
        el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, button: 0, detail: 2 }))
        return { note: `double-clicked ${request.ref}` }
      }
      case 'hover': {
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
        const { x, y } = elementCenter(el)
        const init = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y }
        try {
          el.dispatchEvent(new PointerEvent('pointerover', { ...init, pointerType: 'mouse', isPrimary: true }))
          el.dispatchEvent(new PointerEvent('pointerenter', { ...init, bubbles: false, pointerType: 'mouse', isPrimary: true }))
        } catch {
          // Ignore missing PointerEvent constructor.
        }
        el.dispatchEvent(new MouseEvent('mouseover', init))
        el.dispatchEvent(new MouseEvent('mouseenter', { ...init, bubbles: false }))
        el.dispatchEvent(new MouseEvent('mousemove', init))
        return { note: `hovered ${request.ref}` }
      }
      case 'type': {
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
        if (typeof el.focus === 'function') el.focus({ preventScroll: true })
        const tag = el.tagName.toLowerCase()
        if (tag === 'input' || tag === 'textarea') {
          const next = request.replace ? request.text : `${el.value || ''}${request.text}`
          setNativeValue(el, next)
          el.dispatchEvent(new Event('input', { bubbles: true }))
          el.dispatchEvent(new Event('change', { bubbles: true }))
        } else if (el.isContentEditable) {
          if (request.replace) el.textContent = ''
          if (!document.execCommand?.('insertText', false, request.text)) {
            el.textContent = request.replace ? request.text : `${el.textContent || ''}${request.text}`
          }
          el.dispatchEvent(new Event('input', { bubbles: true }))
        } else {
          throw new Error(`${request.ref} is not an editable field`)
        }
        return { note: `typed into ${request.ref}` }
      }
      case 'select': {
        const chosen = performSelect(el, request.text)
        if (!chosen) throw new Error(`no option matching "${request.text}" in ${request.ref}`)
        return { note: `selected "${request.text}" in ${request.ref}` }
      }
      case 'press': {
        if (typeof el.focus === 'function') el.focus({ preventScroll: true })
        performPress(el, request.key)
        return { note: `pressed ${request.key} in ${request.ref}` }
      }
      default:
        throw new Error(`unknown action "${request.action}"`)
    }
  }

  api.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.source !== 'milo-bg') return false
    try {
      if (message.method === 'snapshot') {
        sendResponse({ ok: true, result: takeSnapshot(message.base ?? 0, message.nonce, message.query ?? '') })
      } else if (message.method === 'text') {
        sendResponse({ ok: true, result: readPageText(message.offset, message.limit) })
      } else if (message.method === 'act') {
        sendResponse({ ok: true, result: performAction(message.nonce, message.request) })
      } else {
        sendResponse({ ok: false, error: `Unknown content script method "${message.method}".` })
      }
    } catch (error) {
      sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) })
    }
    return false
  })
})()
