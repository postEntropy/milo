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
let config = { serverUrl: DEFAULT_SERVER_URL, token: '' }

function isAllowedTabUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function isLoopbackWsUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return false
    const host = parsed.hostname.toLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1'
  } catch {
    return false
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
    serverUrl: config.serverUrl,
    hasToken: Boolean(config.token),
    lentTabId,
    lentTabTitle,
    lentTabUrl,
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
    // Re-inject once in case the tab finished loading before content.js landed.
    await injectContentScript(tabId)
    const retry = await api.tabs.sendMessage(tabId, { source: 'milo-bg', ...payload })
    if (!retry) throw error
    return retry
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
    if (lentTabId === null || params?.tabId !== lentTabId) {
      sendJson({ type: 'response', id, ok: false, error: 'No matching tab is currently lent.' })
      return
    }

    if (method === 'navigate') {
      const targetUrl = String(params.url || '')
      if (!isAllowedTabUrl(targetUrl)) {
        sendJson({ type: 'response', id, ok: false, error: 'Only http and https URLs are allowed.' })
        return
      }
      const loaded = waitForTabComplete(lentTabId, NAV_TIMEOUT_MS)
      await api.tabs.update(lentTabId, { url: targetUrl })
      await loaded
      const tab = await api.tabs.get(lentTabId)
      if (!tab.url || !isAllowedTabUrl(tab.url)) {
        releaseTab('non-http navigation')
        sendJson({ type: 'response', id, ok: false, error: 'The lent tab navigated away from http(s).' })
        return
      }
      lentTabUrl = tab.url
      lentTabTitle = tab.title || ''
      try {
        await injectContentScript(lentTabId)
      } catch (error) {
        sendJson({
          type: 'response',
          id,
          ok: false,
          error: `Could not attach to ${tab.url} after navigation — click Lend this tab again. (${error instanceof Error ? error.message : String(error)})`,
        })
        return
      }
      sendJson({ type: 'response', id, ok: true, result: { url: lentTabUrl, title: lentTabTitle } })
      return
    }

    if (method === 'screenshot') {
      const tab = await api.tabs.get(lentTabId)
      const dataUrl = await api.tabs.captureVisibleTab(tab.windowId, { format: 'png' })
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

function clearLeaseState() {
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
  lentTabId = tab.id
  lentTabTitle = tab.title || ''
  lentTabUrl = tab.url
  lastError = ''
  setBadge(true)
  sendJson({ type: 'lend', tabId: lentTabId, url: lentTabUrl, title: lentTabTitle })
}

function scheduleReconnect() {
  if (reconnectTimer !== null) return
  if (!config.token || !isLoopbackWsUrl(config.serverUrl)) return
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
  if (!config.token) {
    connected = false
    lastError = 'Paste your Milo token to connect.'
    return
  }
  if (!isLoopbackWsUrl(config.serverUrl)) {
    connected = false
    lastError = 'Server URL must point to ws://127.0.0.1, localhost, or [::1].'
    return
  }
  disconnect()

  let url
  try {
    url = new URL(config.serverUrl)
    url.searchParams.set('t', config.token)
  } catch {
    lastError = 'Invalid server URL.'
    return
  }

  let nextSocket
  try {
    nextSocket = new WebSocket(url.toString())
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error)
    scheduleReconnect()
    return
  }

  socket = nextSocket
  nextSocket.addEventListener('open', () => {
    if (socket !== nextSocket) return
    lastError = ''
    sendJson({ type: 'hello', version: PROTOCOL_VERSION, browser: BROWSER_KIND })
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
    lastError = 'Could not reach Milo on loopback.'
  })

  nextSocket.addEventListener('close', () => {
    if (socket !== nextSocket) return
    socket = null
    connected = false
    clearLeaseState()
    scheduleReconnect()
  })
}

api.tabs.onRemoved.addListener((tabId) => {
  if (tabId === lentTabId) releaseTab('tab closed')
})

api.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (tabId !== lentTabId) return
  if (typeof changeInfo.url === 'string' && !isAllowedTabUrl(changeInfo.url)) {
    releaseTab('non-http navigation')
    return
  }
  if (changeInfo.status === 'complete' && tab.url) {
    if (!isAllowedTabUrl(tab.url)) {
      releaseTab('non-http navigation')
      return
    }
    lentTabUrl = tab.url
    lentTabTitle = tab.title || ''
    void injectContentScript(tabId).catch(() => {
      // Cross-origin navigation may drop activeTab access until the user lends again.
    })
    sendJson({ type: 'tab_updated', tabId, url: lentTabUrl, title: lentTabTitle })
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
    if (!isLoopbackWsUrl(serverUrl)) {
      sendResponse({ ok: false, error: 'Server URL must use ws:// or wss:// on 127.0.0.1, localhost, or [::1].' })
      return false
    }
    config = { serverUrl, token }
    void api.storage.local.set({ serverUrl, token }).then(() => {
      connect()
      sendResponse({ ok: true, status: getStatus() })
    })
    return true
  }

  if (message.type === 'lend') {
    void lendActiveTab()
      .then(() => sendResponse({ ok: true, status: getStatus() }))
      .catch((error) => {
        lastError = error instanceof Error ? error.message : String(error)
        sendResponse({ ok: false, error: lastError, status: getStatus() })
      })
    return true
  }

  if (message.type === 'release') {
    releaseTab('stopped by user')
    sendResponse({ ok: true, status: getStatus() })
    return false
  }

  if (message.type === 'reconnect') {
    connect()
    sendResponse({ ok: true, status: getStatus() })
    return false
  }

  return false
})

async function boot() {
  const stored = await api.storage.local.get(['serverUrl', 'token'])
  config = {
    serverUrl: typeof stored.serverUrl === 'string' && stored.serverUrl.trim() ? stored.serverUrl.trim() : DEFAULT_SERVER_URL,
    token: typeof stored.token === 'string' ? stored.token.trim() : '',
  }
  setBadge(false)
  if (config.token) connect()
}

void boot()
