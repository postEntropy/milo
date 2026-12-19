const api = globalThis.browser ?? globalThis.chrome

const statusDot = document.getElementById('status-dot')
const statusText = document.getElementById('status-text')
const lentCard = document.getElementById('lent-card')
const lentTitle = document.getElementById('lent-title')
const errorEl = document.getElementById('error')
const toggleBtn = document.getElementById('toggle-btn')
const settingsEl = document.getElementById('settings')
const settingsForm = document.getElementById('settings-form')
const serverUrlInput = document.getElementById('server-url')
const tokenInput = document.getElementById('token')

let currentStatus = {
  connected: false,
  serverUrl: 'ws://127.0.0.1:7717/browser-ext/ws',
  hasToken: false,
  lentTabId: null,
  lentTabTitle: '',
  lentTabUrl: '',
  lastError: '',
}

function render(status, overrideError = '') {
  currentStatus = status
  const isLent = status.lentTabId !== null

  statusDot.className = isLent ? 'dot lent' : status.connected ? 'dot connected' : 'dot'
  statusText.textContent = isLent ? 'Lent' : status.connected ? 'Connected' : 'Disconnected'

  if (isLent) {
    lentCard.hidden = false
    lentTitle.textContent = status.lentTabTitle || status.lentTabUrl || `Tab ${status.lentTabId}`
    toggleBtn.textContent = 'Stop lending'
    toggleBtn.className = 'stop'
    toggleBtn.disabled = false
  } else {
    lentCard.hidden = true
    lentTitle.textContent = ''
    toggleBtn.textContent = 'Lend this tab'
    toggleBtn.className = 'primary'
    toggleBtn.disabled = !status.connected
  }

  const message = overrideError || status.lastError || ''
  if (message) {
    errorEl.textContent = message
    errorEl.hidden = false
  } else {
    errorEl.textContent = ''
    errorEl.hidden = true
  }

  if (!status.hasToken) {
    settingsEl.open = true
  }
}

async function send(payload) {
  return api.runtime.sendMessage({ source: 'milo-popup', ...payload })
}

async function refresh() {
  const response = await send({ type: 'status' })
  if (response?.status) render(response.status)
}

async function loadFields() {
  const stored = await api.storage.local.get(['serverUrl', 'token'])
  if (typeof stored.serverUrl === 'string' && stored.serverUrl.trim()) {
    serverUrlInput.value = stored.serverUrl.trim()
  }
  if (typeof stored.token === 'string') {
    tokenInput.value = stored.token
  }
}

toggleBtn.addEventListener('click', () => {
  const type = currentStatus.lentTabId !== null ? 'release' : 'lend'
  void send({ type }).then((response) => {
    if (response?.status) render(response.status, response.ok ? '' : response.error || '')
  })
})

settingsForm.addEventListener('submit', (event) => {
  event.preventDefault()
  const serverUrl = serverUrlInput.value.trim()
  const token = tokenInput.value.trim()
  void send({ type: 'save_config', serverUrl, token }).then((response) => {
    if (!response) return
    if (!response.ok) {
      render(currentStatus, response.error || 'Could not save settings.')
      return
    }
    if (response.status) render(response.status)
    setTimeout(() => void refresh(), 250)
    setTimeout(() => void refresh(), 1000)
  })
})

void loadFields().then(refresh)
