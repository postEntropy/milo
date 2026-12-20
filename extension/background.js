const api = globalThis.browser ?? globalThis.chrome
const PROTOCOL_VERSION = 1
const DEFAULT_SERVER_URL = 'ws://127.0.0.1:7717/browser-ext/ws'
const RECONNECT_DELAY_MS = 3000
const NAV_TIMEOUT_MS = 20000

const BROWSER_KIND = navigator.userAgent.toLowerCase().includes('firefox') ? 'firefox' : 'chromium'

let socket = null
let connected = false
let reconnectTimer = null
let lentTabId = null
let lentTabTitle = ''
let lentTabUrl = ''
let lastError = ''
let navigatingTabId = null
let needsAccess = null
let paused = false
let config = { serverUrl: DEFAULT_SERVER_URL, token: '' }

function isAllowedTabUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

// Chromium ignores IPv6 literals in connect-src. Enforce the host on the
// exact URL used for the socket, before adding any credentials.
function parseLoopbackWsUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return null
    if (parsed.username || parsed.password || parsed.hash) return null
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) return null
    return parsed
  } catch {
    return null
  }
}

function setBadge(active) {
  void api.action.setBadgeText({ text: active ? 'ON' : '' })
  if (active) {
    void api.action.setBadgeBackgroundColor({ color: '#c26d4b' })
  }
}

function sendJson(payload) {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(payload))
  }
}

function getStatus() {
  return {
    connected,
    paused,
    serverUrl: config.serverUrl,
    hasToken: Boolean(config.token),
    lentTabId,
    lentTabTitle,
    lentTabUrl,
    needsAccess,
    lastError,
  }
}

async function injectContentScript(tabId) {
  await api.scripting.executeScript({
    target: { tabId },
    files: ['content.js'],
  })
}

async function sendToTab(tabId, payload) {
  try {
    return await api.tabs.sendMessage(tabId, { source: 'milo-bg', ...payload })
  } catch (error) {
    // A lost reply does not tell us whether the page already acted.
    if (payload.method === 'act') {
      throw new Error(`Action outcome unknown. Check the page before retrying. ${String(error)}`)
    }
    // Re-inject once in case the tab finished loading before content.js landed.
    await injectContentScript(tabId)
    const retry = await api.tabs.sendMessage(tabId, { source: 'milo-bg', ...payload })
    if (!retry) throw error
    return retry
  }
}

async function captureLentTab(tabId) {
  const { windowId } = await api.tabs.get(tabId)
  let changed = false
  const onActivated = (info) => {
    if (info.windowId === windowId) changed = true
  }
  async function checkActive() {
    const tab = await api.tabs.get(tabId)
    if (changed || !tab.active || tab.windowId !== windowId || lentTabId !== tabId) {
      throw new Error('Keep the lent tab active throughout the screenshot.')
    }
  }

  // Chromium captures a window's active tab. Discard even a switch away and back.
  api.tabs.onActivated.addListener(onActivated)
  try {
    await checkActive()
    const options = { format: 'png' }
    const image = api.tabs.captureTab
      ? await api.tabs.captureTab(tabId, options)
      : await api.tabs.captureVisibleTab(windowId, options)
    await checkActive()
    return image
  } finally {
    api.tabs.onActivated.removeListener(onActivated)
  }
}

function waitForTabComplete(tabId, timeoutMs) {
  return new Promise((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      api.tabs.onUpdated.removeListener(onUpdated)
      resolve()
    }
    const onUpdated = (updatedId, changeInfo) => {
      if (updatedId === tabId && changeInfo.status === 'complete') finish()
    }
    const timer = setTimeout(finish, timeoutMs)
    api.tabs.onUpdated.addListener(onUpdated)
  })
}

async function handleRequest(message) {
  const { id, method, params } = message
  try {
    if (paused) {
      sendJson({ type: 'response', id, ok: false, error: 'Browser access is paused in Milo Browser Bridge. Open the extension and choose Resume.' })
      return
    }

    const hasExplicitTab = typeof params?.tabId === 'number'

    if (method === 'navigate') {
      const targetUrl = String(params?.url || '')
      if (!isAllowedTabUrl(targetUrl)) {
        sendJson({ type: 'response', id, ok: false, error: 'Only http and https URLs are allowed.' })
        return
      }
      if (navigatingTabId !== null) throw new Error('Wait for the current page to finish loading.')
      if (!hasExplicitTab) {
        if (lentTabId !== null) releaseTab('replaced by a new tab')
        const created = await api.tabs.create({ url: targetUrl, active: true })
        if (!created || typeof created.id !== 'number') {
          throw new Error('Could not open a new browser tab.')
        }
        const tabId = created.id
        navigatingTabId = tabId
        try {
          await waitForTabComplete(tabId, NAV_TIMEOUT_MS)
          const tab = await api.tabs.get(tabId)
          if (!tab?.url || !isAllowedTabUrl(tab.url)) {
            throw new Error('The opened tab navigated away from http(s).')
          }
          await injectContentScript(tabId)
          needsAccess = null
          lentTabId = tabId
          lentTabUrl = tab.url
          lentTabTitle = tab.title || ''
          lastError = ''
          setBadge(true)
          sendJson({ type: 'lend', tabId, url: lentTabUrl, title: lentTabTitle })
          sendJson({ type: 'response', id, ok: true, result: { tabId, url: lentTabUrl, title: lentTabTitle } })
        } finally {
          navigatingTabId = null
        }
        return
      }
      if (lentTabId === null || params.tabId !== lentTabId) {
        sendJson({ type: 'response', id, ok: false, error: 'No matching tab is currently attached.' })
        return
      }
      const tabId = params.tabId
      navigatingTabId = tabId
      try {
        const loaded = waitForTabComplete(tabId, NAV_TIMEOUT_MS)
        await api.tabs.update(tabId, { url: targetUrl })
        await loaded
        const tab = await api.tabs.get(tabId)
        if (lentTabId !== tabId) return
        if (!isAllowedTabUrl(tab.url)) {
          releaseTab('non-http navigation')
          return
        }
        lentTabUrl = tab.url
        lentTabTitle = tab.title || ''
        try {
          await injectContentScript(tabId)
        } catch {
          if (lentTabId !== tabId) return
          const host = new URL(tab.url).host
          sendJson({
            type: 'response', id, ok: false,
            error: `Opened ${host}, but access ended. Ask the user to stay on that exact tab, open Milo Browser Bridge and choose Use this tab. Then use browser_snapshot to continue without reopening the URL.`,
          })
          requestAccess(tab)
          return
        }
        if (lentTabId === tabId) sendJson({ type: 'response', id, ok: true, result: { tabId, url: lentTabUrl, title: lentTabTitle } })
      } finally {
        navigatingTabId = null
      }
      return
    }

    if (method === 'snapshot' || method === 'text' || method === 'screenshot') {
      if (!hasExplicitTab) {
        await lendActiveTab()
      } else if (lentTabId === null || params.tabId !== lentTabId) {
        sendJson({ type: 'response', id, ok: false, error: 'No matching tab is currently attached.' })
        return
      }
    } else if (lentTabId === null || !hasExplicitTab || params.tabId !== lentTabId) {
      sendJson({ type: 'response', id, ok: false, error: 'No matching tab is currently attached.' })
      return
    }

    if (method === 'screenshot') {
      const dataUrl = await captureLentTab(lentTabId)
      sendJson({ type: 'response', id, ok: true, result: dataUrl })
      return
    }

    if (method === 'snapshot' || method === 'text' || method === 'act') {
      const reply = await sendToTab(lentTabId, {
        method,
        base: params.base,
        nonce: params.nonce,
        request: params.request,
      })
      if (!reply) {
        sendJson({ type: 'response', id, ok: false, error: 'Content script returned no response.' })
      } else if (reply.ok) {
        sendJson({ type: 'response', id, ok: true, result: reply.result })
      } else {
        sendJson({ type: 'response', id, ok: false, error: reply.error || 'Content script error.' })
      }
      return
    }

    sendJson({ type: 'response', id, ok: false, error: `Unknown method "${method}".` })
  } catch (error) {
    sendJson({
      type: 'response',
      id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

function requestAccess(tab) {
  if (lentTabId !== tab.id || lentTabUrl !== tab.url) return
  releaseTab('site access ended')
  needsAccess = { tabId: tab.id, host: new URL(tab.url).host }
  void api.action.setBadgeText({ text: '!' })
}

function clearLeaseState() {
  needsAccess = null
  lentTabId = null
  lentTabTitle = ''
  lentTabUrl = ''
  setBadge(false)
}

function releaseTab(reason = 'stopped') {
  if (lentTabId === null) return
  const tabId = lentTabId
  clearLeaseState()
  sendJson({ type: 'release', tabId, reason })
}

async function lendActiveTab() {
  if (!connected) {
    throw new Error('Not connected to Milo. Check the server URL and token first.')
  }
  const [tab] = await api.tabs.query({ active: true, currentWindow: true })
  if (!tab || typeof tab.id !== 'number') {
    throw new Error('No active browser tab found.')
  }
  if (!tab.url || !isAllowedTabUrl(tab.url)) {
    throw new Error('Only http and https tabs can be lent to Milo.')
  }
  await injectContentScript(tab.id)
  if (lentTabId !== null && lentTabId !== tab.id) {
    releaseTab('replaced by another tab')
  }
  needsAccess = null
  lentTabId = tab.id
  lentTabTitle = tab.title || ''
  lentTabUrl = tab.url
  lastError = ''
  setBadge(true)
  sendJson({ type: 'lend', tabId: lentTabId, url: lentTabUrl, title: lentTabTitle })
}

function scheduleReconnect() {
  if (reconnectTimer !== null) return
  if (!config.token || !parseLoopbackWsUrl(config.serverUrl)) return
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    connect()
  }, RECONNECT_DELAY_MS)
}

function disconnect() {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
  const active = socket
  socket = null
  connected = false
  clearLeaseState()
  if (active) active.close(1000, 'Reconfiguring')
}

function connect() {
  disconnect()
  if (!config.token) {
    connected = false
    lastError = 'Paste your Milo token to connect.'
    return
  }
  const url = parseLoopbackWsUrl(config.serverUrl)
  if (!url) {
    connected = false
    lastError = 'Server URL must point to ws://127.0.0.1, localhost, or [::1].'
    return
  }
  url.searchParams.set('t', config.token)

  let nextSocket
  try {
    nextSocket = new WebSocket(url.toString())
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error)
    scheduleReconnect()
    return
  }

  socket = nextSocket
  // Chromium suspends idle MV3 workers after 30 seconds. Refresh the
  // handshake while connected so an idle tab stays available.
  const hello = () => sendJson({
    type: 'hello',
    version: PROTOCOL_VERSION,
    browser: BROWSER_KIND,
    extensionVersion: api.runtime.getManifest().version,
    autoAttach: !paused,
  })
  let heartbeat
  nextSocket.addEventListener('open', () => {
    if (socket !== nextSocket) return
    lastError = ''
    hello()
    if (BROWSER_KIND === 'chromium') {
      heartbeat = setInterval(() => {
        if (socket === nextSocket) hello()
      }, 20000)
    }
  })

  nextSocket.addEventListener('message', (event) => {
    if (socket !== nextSocket) return
    let message
    try {
      message = JSON.parse(String(event.data))
    } catch {
      return
    }
    if (!message || typeof message.type !== 'string') return

    if (message.type === 'welcome') {
      connected = true
      lastError = ''
      return
    }
    if (message.type === 'revoked') {
      lastError = message.reason || 'Lease revoked by Milo.'
      clearLeaseState()
      return
    }
    if (message.type === 'request') {
      void handleRequest(message)
    }
  })

  nextSocket.addEventListener('error', () => {
    if (socket !== nextSocket) return
    lastError = 'Start milo serve and check the server URL and Web token.'
  })

  nextSocket.addEventListener('close', () => {
    clearInterval(heartbeat)
    if (socket !== nextSocket) return
    socket = null
    connected = false
    lastError ||= 'Connection lost. Check milo serve and the Web token. Retrying…'
    clearLeaseState()
    scheduleReconnect()
  })
}

api.tabs.onRemoved.addListener((tabId) => {
  if (tabId === needsAccess?.tabId) clearLeaseState()
  if (tabId === lentTabId) releaseTab('tab closed')
})

api.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (tabId === needsAccess?.tabId && changeInfo.url) clearLeaseState()
  if (tabId !== lentTabId) return
  if (typeof changeInfo.url === 'string' && !isAllowedTabUrl(changeInfo.url)) {
    releaseTab('non-http navigation')
    return
  }
  if (changeInfo.status === 'complete' && tab.url && navigatingTabId !== tabId) {
    if (!isAllowedTabUrl(tab.url)) {
      releaseTab('non-http navigation')
      return
    }
    lentTabUrl = tab.url
    lentTabTitle = tab.title || ''
    void injectContentScript(tabId).then(() => {
      if (tabId === lentTabId && tab.url === lentTabUrl) {
        sendJson({ type: 'tab_updated', tabId, url: lentTabUrl, title: lentTabTitle })
      }
    }, () => requestAccess(tab))
  }
})

api.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.source !== 'milo-popup') return false

  if (message.type === 'status') {
    sendResponse({ ok: true, status: getStatus() })
    return false
  }

  if (message.type === 'save_config') {
    const serverUrl = String(message.serverUrl || DEFAULT_SERVER_URL).trim()
    const token = String(message.token || '').trim()
    if (!token) {
      sendResponse({ ok: false, error: 'Paste the Web token from Milo Settings → Web.' })
      return false
    }
    if (!parseLoopbackWsUrl(serverUrl)) {
      sendResponse({ ok: false, error: 'Server URL must use ws:// or wss:// on 127.0.0.1, localhost, or [::1].' })
      return false
    }
    config = { serverUrl, token }
    void api.storage.local.set({ serverUrl, token }).then(() => {
      connect()
      sendResponse({ ok: true, status: getStatus() })
    }).catch((error) => sendResponse({ ok: false, error: String(error) }))
    return true
  }

  if (message.type === 'lend') {
    void lendActiveTab()
      .then(() => sendResponse({ ok: true, status: getStatus() }))
      .catch((error) => {
        sendResponse({ ok: false, error: error.message || String(error), status: getStatus() })
      })
    return true
  }

  if (message.type === 'release') {
    releaseTab('stopped by user')
    sendResponse({ ok: true, status: getStatus() })
    return false
  }

  if (message.type === 'set_paused') {
    paused = Boolean(message.paused)
    if (paused) releaseTab('paused by user')
    void api.storage.local.set({ paused }).then(() => {
      if (connected) {
        sendJson({
          type: 'hello',
          version: PROTOCOL_VERSION,
          browser: BROWSER_KIND,
          extensionVersion: api.runtime.getManifest().version,
          autoAttach: !paused,
        })
      }
      sendResponse({ ok: true, status: getStatus() })
    }).catch((error) => sendResponse({ ok: false, error: String(error) }))
    return true
  }

  if (message.type === 'reconnect') {
    connect()
    sendResponse({ ok: true, status: getStatus() })
    return false
  }

  return false
})

async function boot() {
  const stored = await api.storage.local.get(['serverUrl', 'token', 'paused'])
  config = {
    serverUrl: typeof stored.serverUrl === 'string' && stored.serverUrl.trim() ? stored.serverUrl.trim() : DEFAULT_SERVER_URL,
    token: typeof stored.token === 'string' ? stored.token.trim() : '',
  }
  paused = stored.paused === true
  setBadge(false)
  if (config.token) connect()
}

void boot()
