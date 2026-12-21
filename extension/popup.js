const api = globalThis.browser ?? globalThis.chrome

const statusDot = document.getElementById('status-dot')
const statusText = document.getElementById('status-text')
const lentCard = document.getElementById('lent-card')
const lentTitle = document.getElementById('lent-title')
const errorEl = document.getElementById('error')
const grantAccessBtn = document.getElementById('grant-access-btn')
const toggleBtn = document.getElementById('toggle-btn')
const releaseBtn = document.getElementById('release-btn')
const pauseBtn = document.getElementById('pause-btn')
const settingsEl = document.getElementById('settings')
const settingsForm = document.getElementById('settings-form')
const serverUrlInput = document.getElementById('server-url')
const tokenInput = document.getElementById('token')
const saveBtn = settingsForm.querySelector('button')
const hint = document.getElementById('hint')
const site = document.getElementById('site')
let connected = false
let toggleAction = 'lend'
let paused = false
let hadError = false
let initialized = false
let revision = 0
let actionError = ''

function showError(message) {
  if (errorEl.textContent !== message) errorEl.textContent = message
  errorEl.hidden = !message
}

function safeHost(rawUrl) {
  try {
    return new URL(rawUrl).host
  } catch {
    return ''
  }
}

function render(status, tab) {
  const lent = status.lentTabId !== null
  const lentThisTab = lent && tab?.id !== undefined && status.lentTabId === tab.id
  const lentOtherTab = lent && !lentThisTab
  const pending = status.needsAccess
  const isConnected = Boolean(status.connected)
  const isPaused = Boolean(status.paused)
  const missingSiteAccess = isConnected && !isPaused && status.hasHostPermissions === false
  const eligible = /^https?:\/\//i.test(tab?.url ?? '')
  const hasError = Boolean(!status.connected && status.lastError)
  const isCustomUrl = Boolean(serverUrlInput.value && serverUrlInput.value !== serverUrlInput.defaultValue)
  if (!initialized && (!status.hasToken || hasError)) settingsEl.open = true
  if (hasError && !hadError) settingsEl.open = true
  if (hasError || isCustomUrl) serverUrlInput.parentElement.open = true
  if (!connected && status.connected) settingsEl.open = false
  initialized = true
  hadError = hasError
  connected = isConnected
  paused = isPaused
  statusDot.className = lent ? 'dot lent' : connected && !paused && !missingSiteAccess ? 'dot connected' : 'dot'
  statusText.textContent = paused ? 'Paused' : lent ? 'Active' : missingSiteAccess ? 'Site access needed' : pending ? 'Access ended' : connected ? 'Connected'
    : !status.hasToken ? 'Set up' : status.lastError ? 'Disconnected' : 'Connecting…'

  const showSite = connected && !paused && (lent || (!missingSiteAccess && (eligible || pending)))
  lentCard.hidden = !showSite
  toggleBtn.parentElement.hidden = !connected
  grantAccessBtn.hidden = !missingSiteAccess
  toggleBtn.hidden = paused || (!lent && (missingSiteAccess || !eligible))
  releaseBtn.hidden = paused || missingSiteAccess || !(lentOtherTab && eligible)
  if (lentThisTab || (lentOtherTab && (!eligible || missingSiteAccess))) {
    toggleAction = 'release'
    toggleBtn.textContent = 'Release tab'
    toggleBtn.className = 'stop'
  } else {
    toggleAction = 'lend'
    toggleBtn.textContent = 'Use this tab'
    toggleBtn.className = 'primary'
  }
  pauseBtn.textContent = paused ? 'Resume' : 'Pause'
  if (showSite) {
    site.textContent = lentThisTab ? 'Attached tab' : lentOtherTab ? 'Attached to another tab' : eligible ? 'Current tab' : 'Previous tab'
    lentTitle.textContent = lent ? safeHost(status.lentTabUrl) : eligible ? safeHost(tab.url) : pending.host
  }
  let guidance
  if (!connected) {
    guidance = status.hasToken ? '' : 'Start milo serve. In Milo, open Tools → Browser → Browser extension → Copy token.'
  } else if (paused) {
    guidance = 'Browser access is paused. Milo uses its isolated browser until you resume.'
  } else if (missingSiteAccess) {
    guidance = 'Site access is required for automatic tabs. Choose Allow site access, or pause to use Milo\'s isolated browser.'
  } else if (lentThisTab) {
    guidance = 'Milo is attached to this tab in your private Session.'
  } else if (lentOtherTab) {
    guidance = eligible
      ? 'Milo is attached to another tab. Choose Use this tab to switch, or Release tab to detach.'
      : 'Milo is attached to another tab in your private Session.'
  } else if (pending) {
    guidance = pending.tabId === tab?.id
      ? 'Milo lost access to this page. Check site permissions and try again.'
      : `To continue on ${pending.host}, return to that tab and choose Use this tab.`
  } else if (!eligible) {
    guidance = 'Connected. Milo can open a new tab when you ask in a private Session.'
  } else {
    guidance = 'Ready. Milo can open or read tabs in your private Session.'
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
    grantAccessBtn.disabled = true
    toggleBtn.disabled = true
    releaseBtn.disabled = true
    pauseBtn.disabled = true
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
      grantAccessBtn.disabled = false
      toggleBtn.disabled = false
      releaseBtn.disabled = false
      pauseBtn.disabled = false
      saveBtn.disabled = false
    }
  }
}

grantAccessBtn.addEventListener('click', () => {
  if (typeof api.permissions?.request !== 'function') {
    actionError = 'Enable "Access your data for all websites" in Firefox about:addons → Milo Browser Bridge → Permissions.'
    showError(actionError)
    return
  }
  const permissionRequest = api.permissions.request({ origins: ['<all_urls>'] })
  Promise.resolve(permissionRequest).then(
    () => update({ type: 'refresh_permissions' }),
    (error) => {
      actionError = error?.message || String(error)
      showError(actionError)
    },
  )
})

toggleBtn.addEventListener('click', () => {
  void update({ type: toggleAction })
})

releaseBtn.addEventListener('click', () => {
  void update({ type: 'release' })
})

pauseBtn.addEventListener('click', () => {
  void update({ type: 'set_paused', paused: !paused })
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
