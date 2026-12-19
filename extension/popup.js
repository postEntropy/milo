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
const saveBtn = settingsForm.querySelector('button')
const hint = document.getElementById('hint')
const site = document.getElementById('site')
let connected = false
let activeLend = false
let hadError = false
let initialized = false
let revision = 0
let actionError = ''

function showError(message) {
  if (errorEl.textContent !== message) errorEl.textContent = message
  errorEl.hidden = !message
}

function render(status, tab) {
  const lent = status.lentTabId !== null
  const pending = status.needsAccess
  const eligible = /^https?:\/\//i.test(tab?.url ?? '')
  const hasError = Boolean(!status.connected && status.lastError)
  const isCustomUrl = Boolean(serverUrlInput.value && serverUrlInput.value !== serverUrlInput.defaultValue)
  if (!initialized && (!status.hasToken || hasError)) settingsEl.open = true
  if (hasError && !hadError) settingsEl.open = true
  if (hasError || isCustomUrl) serverUrlInput.parentElement.open = true
  if (!connected && status.connected) settingsEl.open = false
  initialized = true
  hadError = hasError
  connected = status.connected
  activeLend = lent
  statusDot.className = lent ? 'dot lent' : connected ? 'dot connected' : 'dot'
  statusText.textContent = lent ? 'Lent' : pending ? 'Access ended' : connected ? 'Connected'
    : !status.hasToken ? 'Set up' : status.lastError ? 'Disconnected' : 'Connecting…'

  const showSite = connected && (lent || eligible || pending)
  lentCard.hidden = !showSite
  toggleBtn.parentElement.hidden = !connected || (!lent && !eligible)
  toggleBtn.textContent = lent ? 'Stop lending' : 'Lend this tab'
  toggleBtn.className = lent ? 'stop' : 'primary'
  if (showSite) {
    site.textContent = lent ? 'Lent tab' : eligible ? 'Current tab' : 'Previous tab'
    lentTitle.textContent = lent ? new URL(status.lentTabUrl).host : eligible ? new URL(tab.url).host : pending.host
  }
  let guidance
  if (!connected) {
    guidance = status.hasToken ? '' : 'Start milo serve. In Milo, open Tools → Browser → Lend a tab → Copy token.'
  } else if (lent) {
    guidance = 'Ask Milo about this tab in a private Session. Milo can act as you here.'
  } else if (pending) {
    guidance = pending.tabId === tab?.id
      ? 'The site changed. Lend this tab again, then tell Milo to continue.'
      : `To continue on ${pending.host}, return to that tab and lend it again.`
  } else if (!eligible) {
    guidance = 'Open the site you want Milo to use, then reopen this extension.'
  } else {
    guidance = 'Milo can act as you on this tab. Changing sites may require lending it again.'
  }
  if (hint.textContent !== guidance) hint.textContent = guidance
  hint.hidden = !guidance
  showError(actionError || status.lastError || '')
}

async function update(payload = { type: 'status' }) {
  const polling = payload.type === 'status'
  if (saveBtn.disabled) return
  const request = ++revision
  if (!polling) {
    toggleBtn.disabled = true
    saveBtn.disabled = true
  }
  try {
    const response = await api.runtime.sendMessage({ source: 'milo-popup', ...payload })
    if (!response?.ok) throw new Error(response?.error || 'No response from Milo Browser Bridge.')
    if (!polling) actionError = ''
    const [tab] = await api.tabs.query({ active: true, currentWindow: true })
    if (request === revision) render(response.status, tab)
  } catch (error) {
    if (request !== revision) return
    const message = error.message || String(error)
    if (payload.type !== 'status') actionError = message
    showError(message)
  } finally {
    if (!polling) {
      toggleBtn.disabled = false
      saveBtn.disabled = false
    }
  }
}

toggleBtn.addEventListener('click', () => {
  void update({ type: activeLend ? 'release' : 'lend' })
})

settingsForm.addEventListener('submit', (event) => {
  event.preventDefault()
  void update({ type: 'save_config', serverUrl: serverUrlInput.value.trim(), token: tokenInput.value.trim() })
})

async function start() {
  const stored = await api.storage.local.get(['serverUrl', 'token'])
  if (stored.serverUrl) {
    serverUrlInput.value = stored.serverUrl
    serverUrlInput.parentElement.open = stored.serverUrl !== serverUrlInput.defaultValue
  }
  if (stored.token) tokenInput.value = stored.token
  await update()
  setInterval(() => void update(), 1000)
}

void start().catch((error) => showError(error.message || String(error)))
