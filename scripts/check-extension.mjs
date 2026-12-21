import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFile, cp, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocketServer } from 'ws'

// Run inside a disposable copy of the actual background worker.
async function exercise(url, destination) {
  const wait = () => new Promise((resolve) => setTimeout(resolve, 50))
  async function open() {
    const tab = await api.tabs.create({ url })
    while (true) {
      const page = await api.tabs.get(tab.id)
      if (page.url === `${url}/` && page.status === 'complete') break
      await wait()
    }
    return tab.id
  }
  for (const invalid of ['ws://[::2]', 'ws://localhost.example', 'wss://127.0.0.1@example.org', 'http://localhost']) {
    if (parseLoopbackWsUrl(invalid)) throw new Error(`Unsafe destination accepted: ${invalid}`)
  }
  const other = await open()
  const target = await open()
  config = { serverUrl: `${url.replace('http:', 'ws:')}/browser-ext/ws`, token: 'test' }
  connect()
  while (!connected) {
    await wait()
    if (lastError) throw new Error(lastError)
  }
  await api.tabs.update(target, { active: true })
  await lendActiveTab()
  const request = (id, method, params = {}) =>
    handleRequest({ id, method, params: { tabId: target, nonce: 'test', ...params } })
  await request('image', 'screenshot')
  await api.tabs.update(other, { active: true })
  await request('inactive', 'screenshot')
  await api.tabs.update(target, { active: true })
  // Exercise Chromium's window-based fallback on Firefox as well.
  const byId = api.tabs.captureTab
  if (byId) api.tabs.captureTab = undefined
  await request('visible', 'screenshot')
  const method = 'captureVisibleTab'
  const capture = api.tabs[method]
  api.tabs[method] = async () => {
    await api.tabs.update(other, { active: true })
    await api.tabs.update(target, { active: true })
    return 'discard this'
  }
  await request('switched', 'screenshot')
  api.tabs[method] = capture
  if (byId) api.tabs.captureTab = byId
  await request('look', 'snapshot')
  const send = api.tabs.sendMessage
  let attempts = 0
  api.tabs.sendMessage = async (...args) => {
    attempts++
    await send(...args)
    throw new Error('Lost reply')
  }
  await request('click', 'act', { request: { action: 'click', ref: 'r1' } })
  api.tabs.sendMessage = send
  await request('after', 'text')
  await request('crossSite', 'navigate', { url: destination })
  await request('arrival', 'snapshot')
  await request('reloadSame', 'navigate', { url: destination })
  await request('redirect', 'navigate', { url: `${url}/redir` })
  await request('fragment', 'navigate', { url: `${url}/final#details` })
  // A browser can still deny injection on a restricted page.
  const execute = api.scripting.executeScript
  api.scripting.executeScript = async () => { throw new Error('Missing host permission for the tab') }
  await request('changed', 'navigate', { url: `${url}/next` })
  api.scripting.executeScript = execute
  if (getStatus().lentTabId !== null || getStatus().needsAccess?.tabId !== target) {
    throw new Error('A tab without access still appears lent')
  }
  await lendActiveTab()
  if (getStatus().needsAccess) throw new Error('Access warning remained after lending again')
  await request('resumed', 'snapshot')
  sendJson({ type: 'done', attempts })
}

const dir = await mkdtemp(join(tmpdir(), 'milo-extension-'))
const extension = join(dir, 'extension')
const server = createServer((req, res) => {
  if (req.url === '/redir') {
    res.writeHead(302, { Location: '/final' })
    res.end()
    return
  }
  res.setHeader('Content-Type', 'text/html')
  res.end('<button onclick="this.textContent=Number(this.textContent)+1">0</button>')
})
const sockets = new WebSocketServer({ server })
let browser
try {
  const host = process.env.MILO_CHECK_HOST || '127.0.0.1'
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(host))
  server.listen(0, host === '[::1]' ? '::1' : '127.0.0.1')
  await once(server, 'listening')
  const url = `http://${host}:${server.address().port}`
  const destination = `http://${host === 'localhost' ? '127.0.0.1' : 'localhost'}:${server.address().port}/next`
  await cp('extension', extension, { recursive: true })
  await appendFile(join(extension, 'background.js'),
    `\n;(${exercise.toString()})("${url}", "${destination}").catch(error => sendJson({type:"failed",error:String(error)}))`)
  const replies = new Map()
  const done = new Promise((resolve, reject) => {
    sockets.on('connection', (ws, req) => {
      if (req.headers.host !== new URL(url).host || req.url !== '/browser-ext/ws?t=test') {
        reject(new Error('Unexpected WebSocket destination or token'))
        return
      }
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString())
        if (msg.type === 'hello') ws.send(JSON.stringify({ type: 'welcome', version: 1 }))
        if (msg.type === 'response') replies.set(msg.id, msg)
        if (msg.type === 'done') resolve(msg.attempts)
        if (msg.type === 'failed') reject(new Error(msg.error))
      })
    })
    const firefox = process.env.FIREFOX
    const args = firefox ? [
      'run', '--firefox', firefox, '--source-dir', extension, '--no-reload', '--arg=-headless',
    ] : [
      '--headless', '--no-first-run', '--disable-background-networking',
      `--user-data-dir=${join(dir, 'profile')}`, `--load-extension=${extension}`,
      `--disable-extensions-except=${extension}`,
    ]
    browser = spawn(firefox ? 'web-ext' : process.env.CHROMIUM || 'chromium', args, { stdio: 'inherit' })
    browser.on('error', reject)
    browser.on('exit', (code) => reject(new Error(`Browser exited: ${code}`)))
    setTimeout(() => reject(new Error('Extension timed out')), 20000).unref()
  })
  assert.equal(await done, 1)
  assert.match(replies.get('image').result, /^data:image\/png;base64,/)
  assert.match(replies.get('visible').result, /^data:image\/png;base64,/)
  for (const id of ['inactive', 'switched']) {
    assert.equal(replies.get(id).ok, false)
    assert.match(replies.get(id).error, /active/)
  }
  assert.equal(replies.get('look').ok, true)
  assert.match(replies.get('click').error, /outcome unknown/)
  assert.equal(replies.get('after').result.text, '1')
  assert.equal(replies.get('crossSite').result?.url, destination)
  assert.equal(replies.get('arrival').ok, true)
  assert.equal(replies.get('reloadSame').result?.url, destination)
  assert.equal(replies.get('redirect').result?.url, `${url}/final`)
  assert.equal(replies.get('fragment').result?.url, `${url}/final#details`)
  assert.match(replies.get('changed').error, /Use this tab/)
  assert.equal(replies.get('resumed').ok, true)
  console.log('Browser passed screenshot isolation, single-click, cross-site navigation and renewed access checks.')
} finally {
  for (const client of sockets.clients) client.terminate()
  sockets.close()
  server.close()
  if (browser?.exitCode === null && browser.kill('SIGINT')) await once(browser, 'exit')
  await rm(dir, { recursive: true, force: true, maxRetries: 3 })
}
