/**
 * Gmail: find messages, read them, and — at the level the grant allows — act on
 * them.
 *
 * Reading is two calls rather than one because that is the shape of the API —
 * `messages.list` answers with ids, and a body only comes from `messages.get`
 * with `format=full`. Searching *then* reading is also the cheaper order: one
 * list plus the messages that mattered, instead of every hit's body.
 *
 * Each write takes the level it needs and refuses below it with the sentence
 * that fixes it, so a missing scope can never surface as a bare 403.
 */
import { logWarn } from '../../util/log.js'
import { authorizedJson, authorizedResponse, type GoogleOutcome, type GoogleTokens } from './oauth.js'
import { accessLabel, tierAtLeast, type GoogleAccess } from './tiers.js'

const API = 'https://gmail.googleapis.com/gmail/v1/users/me'

/**
 * The grant a write needs, or the sentence saying how to get it. One place, so
 * the policy lives at the single point of decision rather than being re-derived
 * by every caller.
 */
function allowed(
  access: GoogleAccess,
  needed: 'modify' | 'compose' | 'send',
  accountName?: string,
): GoogleOutcome<never> | null {
  if (tierAtLeast(access, needed)) return null
  const reconnect = accountName
    ? `milo google connect --account ${accountName} --access ${needed}`
    : `milo google connect --access ${needed}`
  return {
    ok: false,
    error:
      `Milo's Google grant is ${accessLabel(access)} — this needs ${accessLabel(needed)}. ` +
      `Reconnect with \`${reconnect}\`.`,
  }
}

/** Bodies are cut here: a newsletter is not worth a context window. */
export const BODY_LIMIT = 4000

/** One chunk of a full body when it is read past the cut above. */
export const BODY_PAGE = 20_000

/** Where a page's metadata is fetched: one batch call, not one request per message. */
const BATCH_URL = 'https://gmail.googleapis.com/batch/gmail/v1'

/** The boundary the batch request and its parts share. */
const BATCH_BOUNDARY = 'milo-gmail-batch'

/** How many messages one batch carries. Gmail's own ceiling is a hundred. */
const BATCH_SIZE = 50

/**
 * How many messages a page's metadata is fetched for at a time when the batch call
 * cannot be used. A page costs one request per message on this path — capped here,
 * so a fifty-row page is a handful of requests in flight rather than fifty at once.
 */
const SUMMARY_CONCURRENCY = 8

export interface MailSummary {
  id: string
  threadId: string
  date?: string
  from?: string
  subject?: string
  snippet?: string
  /** The labels the message carries, which is the state the label picker toggles. */
  labelIds?: string[]
}

export interface MailMessage extends MailSummary {
  text: string
  /** True when the body was cut, so a short read is never mistaken for the whole. */
  truncated: boolean
  /** True when the message has no plain-text part and this is its HTML. */
  html: boolean
}

export interface InboxPage {
  messages: MailSummary[]
  /** Gmail's cursor for the next page; absent when this was the last one. */
  nextPageToken?: string
}

/**
 * The inbox's quick filters, each one Gmail's own `is:` operator and the word the
 * screen draws beside it. Declared once, here, so the query and the row of controls
 * that offers it cannot come to disagree about what a filter is.
 */
export const INBOX_FILTERS = [
  { id: 'unread', label: 'Unread' },
  { id: 'starred', label: 'Starred' },
] as const

export type InboxFilter = (typeof INBOX_FILTERS)[number]['id']

export interface InboxQuery {
  pageToken?: string
  limit?: number
  /** Narrow to one of the quick filters. */
  filter?: InboxFilter
  /** Free text as typed, in Gmail's own syntax — a plain word and `from:ana` alike. */
  search?: string
}

/**
 * The Gmail query a page of the inbox is asked for: the inbox itself, narrowed by the
 * quick filter and by whatever the person typed. Built on the side that speaks Gmail's
 * syntax, so the page sends a word and a filter rather than a query string.
 */
export function inboxQuery(options: { filter?: InboxFilter; search?: string } = {}): string {
  const terms = ['in:inbox']
  if (options.filter) terms.push(`is:${options.filter}`)
  const typed = options.search?.trim()
  if (typed) terms.push(typed)
  return terms.join(' ')
}

export interface MailThread {
  id: string
  messages: MailMessage[]
}

export interface DraftInput {
  to: string
  subject: string
  body: string
  /** Set when the draft answers a thread rather than starting one. */
  threadId?: string
}

/** The URL for one call, with a repeated parameter for each header asked for. */
function endpoint(path: string, query: Record<string, string | string[]> = {}): URL {
  const url = new URL(`${API}/${path}`)
  for (const [key, value] of Object.entries(query)) {
    for (const one of Array.isArray(value) ? value : [value]) url.searchParams.append(key, one)
  }
  return url
}

const asString = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)

/** The header the message carries, by name — the API hands them as a list. */
function header(payload: unknown, name: string): string | undefined {
  const headers = (payload as { headers?: unknown }).headers
  if (!Array.isArray(headers)) return undefined
  const found = headers.find(
    (entry) => asString((entry as { name?: unknown }).name)?.toLowerCase() === name.toLowerCase(),
  )
  return found ? asString((found as { value?: unknown }).value) : undefined
}

function summaryOf(id: string, message: unknown): MailSummary {
  const payload = (message as { payload?: unknown }).payload
  const labels = (message as { labelIds?: unknown }).labelIds
  return {
    id,
    threadId: asString((message as { threadId?: unknown }).threadId) ?? '',
    ...(Array.isArray(labels)
      ? { labelIds: labels.filter((label): label is string => typeof label === 'string') }
      : {}),
    ...(header(payload, 'Date') ? { date: header(payload, 'Date')! } : {}),
    ...(header(payload, 'From') ? { from: header(payload, 'From')! } : {}),
    ...(header(payload, 'Subject') ? { subject: header(payload, 'Subject')! } : {}),
    ...(asString((message as { snippet?: unknown }).snippet)
      ? { snippet: asString((message as { snippet?: unknown }).snippet)! }
      : {}),
  }
}

/** The ids a `messages.list`-shaped payload carries, in order. */
function idsOf(payload: unknown): string[] {
  const messages = (payload as { messages?: unknown } | null)?.messages
  if (!Array.isArray(messages)) return []
  return messages.flatMap((entry) =>
    asString((entry as { id?: unknown }).id) ? [asString((entry as { id?: unknown }).id)!] : [],
  )
}

/** The metadata query every summary asks for: the three headers a person chooses by. */
const SUMMARY_HEADERS = ['From', 'Subject', 'Date']

/**
 * List metadata for a set of ids — the three headers a person chooses by, never
 * the bodies: those come one at a time, for whichever the model decides to read.
 *
 * A page is one batch call where Gmail answers it; if the batch endpoint does not,
 * the same metadata is fetched one message at a time so the inbox still opens.
 */
async function summariesFor(tokens: GoogleTokens, ids: string[]): Promise<GoogleOutcome<MailSummary[]>> {
  const batched = await summariesInBatch(tokens, ids)
  if (batched) return batched
  logWarn('the Gmail batch call did not answer — fetching a page of mail one message at a time')
  return summariesOneByOne(tokens, ids)
}

/** The same metadata, one request per message, in flight a bounded few at a time. */
async function summariesOneByOne(tokens: GoogleTokens, ids: string[]): Promise<GoogleOutcome<MailSummary[]>> {
  const details: GoogleOutcome<unknown>[] = []
  for (let start = 0; start < ids.length; start += SUMMARY_CONCURRENCY) {
    const batch = ids.slice(start, start + SUMMARY_CONCURRENCY)
    details.push(
      ...(await Promise.all(
        batch.map((id) => authorizedJson(tokens, metadataUrl(id))),
      )),
    )
  }

  const summaries: MailSummary[] = []
  let firstError: GoogleOutcome<never> | null = null
  for (const [index, detail] of details.entries()) {
    // One message that would not answer does not take the page down with it: the
    // rest of the inbox is still worth reading. Only a page where nothing came
    // back is an error worth reporting.
    if (!detail.ok) {
      firstError ??= detail
      continue
    }
    summaries.push(summaryOf(ids[index]!, detail.value))
  }
  if (summaries.length === 0 && firstError) return firstError
  return { ok: true, value: summaries }
}

/**
 * The metadata for a page in one call, or null when the batch call cannot be used —
 * it did not answer, or answered something that is not the multipart it promised.
 * Null is not an error: it is the signal to fall back to one request per message.
 */
async function summariesInBatch(tokens: GoogleTokens, ids: string[]): Promise<GoogleOutcome<MailSummary[]> | null> {
  const details: (unknown | null)[] = []
  let refused = false

  for (let start = 0; start < ids.length; start += BATCH_SIZE) {
    const batch = ids.slice(start, start + BATCH_SIZE)
    const body = `${batch.map(subRequest).join('')}--${BATCH_BOUNDARY}--\r\n`
    const got = await authorizedResponse(tokens, new URL(BATCH_URL), {
      method: 'POST',
      headers: { 'content-type': `multipart/mixed; boundary=${BATCH_BOUNDARY}` },
      body,
    })
    if (!got.ok) return null
    const boundary = boundaryOf(got.value.headers.get('content-type'))
    if (!boundary) return null
    const parts = parseBatch(await got.value.text(), boundary)
    if (!parts || parts.length !== batch.length) return null
    for (const part of parts) {
      if (part === null) refused = true
      details.push(part)
    }
  }

  // `collect` reports the all-refused page; a page that is merely empty stays empty.
  return collect(ids, details, refused)
}

/** One `messages.get` as a sub-request inside the batch, at the path the batch takes. */
function subRequest(id: string): string {
  const url = metadataUrl(id)
  return `--${BATCH_BOUNDARY}\r\ncontent-type: application/http\r\n\r\nGET ${url.pathname}${url.search}\r\n\r\n`
}

function metadataUrl(id: string): URL {
  return endpoint(`messages/${encodeURIComponent(id)}`, { format: 'metadata', metadataHeaders: SUMMARY_HEADERS })
}

/** The boundary named in a `multipart/mixed; boundary=…` content type. */
function boundaryOf(contentType: string | null): string | null {
  return /boundary="?([^";]+)"?/i.exec(contentType ?? '')?.[1] ?? null
}

/**
 * The JSON each part of a batch answer carries, in order, or null for a part that
 * refused. Null when nothing could be read at all, so the caller can fall back.
 */
function parseBatch(raw: string, boundary: string): (unknown | null)[] | null {
  const parts: (unknown | null)[] = []
  for (const chunk of raw.split(`--${boundary}`)) {
    const part = chunk.replace(/^\r\n/, '').trim()
    if (part === '' || part === '--') continue
    // The part's own headers, then the nested HTTP response it wraps.
    const outerEnd = part.indexOf('\r\n\r\n')
    const nested = outerEnd >= 0 ? part.slice(outerEnd + 4) : part
    const status = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(nested)?.[1]
    const nestedEnd = nested.indexOf('\r\n\r\n')
    const json = nestedEnd >= 0 ? nested.slice(nestedEnd + 4) : ''
    if (status !== '200') {
      parts.push(null)
      continue
    }
    try {
      parts.push(JSON.parse(json) as unknown)
    } catch {
      parts.push(null)
    }
  }
  return parts.length > 0 ? parts : null
}

/** The summaries a page's details make, one message that refused never sinking it. */
function collect(ids: string[], details: (unknown | null)[], refused: boolean): GoogleOutcome<MailSummary[]> {
  const summaries: MailSummary[] = []
  details.forEach((detail, index) => {
    if (detail !== null) summaries.push(summaryOf(ids[index]!, detail))
  })
  if (summaries.length === 0 && refused) return { ok: false, error: 'none of the mail on this page could be read' }
  return { ok: true, value: summaries }
}

/**
 * Search, in Gmail's own syntax — the same one the web search box takes, which is
 * worth saying in the tool's words so the model does not invent a query language.
 */
export async function search(
  tokens: GoogleTokens,
  query: string,
  limit: number,
): Promise<GoogleOutcome<MailSummary[]>> {
  const listed = await authorizedJson(tokens, endpoint('messages', { q: query, maxResults: String(limit) }))
  if (!listed.ok) return listed
  const found = idsOf(listed.value)
  if (found.length === 0) return { ok: true, value: [] }
  return summariesFor(tokens, found)
}

/** The message's own words, from whichever part carries them. */
function plainText(payload: unknown): { text: string; html: boolean } {
  const walk = (part: unknown): { text: string; html: boolean } | null => {
    if (!part || typeof part !== 'object') return null
    const { mimeType, body, parts } = part as { mimeType?: unknown; body?: unknown; parts?: unknown }
    const data = (body as { data?: unknown } | undefined)?.data
    if (asString(data)) {
      const decoded = Buffer.from(asString(data)!, 'base64url').toString('utf8')
      if (mimeType === 'text/plain') return { text: decoded, html: false }
      if (mimeType === 'text/html') {
        // Tried after a plain part: a multipart message almost always has one, and
        // this is the fallback for the rest.
        return { text: decoded, html: true }
      }
    }
    if (Array.isArray(parts)) {
      const found = parts.flatMap((child) => {
        const walked = walk(child)
        return walked ? [walked] : []
      })
      return found.find((one) => !one.html) ?? found[0] ?? null
    }
    return null
  }

  return walk(payload) ?? { text: '', html: false }
}

/** One message, out of an API payload, cut to `BODY_LIMIT`. */
function messageOf(id: string, raw: unknown): MailMessage {
  const payload = (raw as { payload?: unknown }).payload
  const { text, html } = plainText(payload)
  const cut = text.length > BODY_LIMIT
  return {
    ...summaryOf(id, raw),
    text: cut ? `${text.slice(0, BODY_LIMIT)}\n… [cut here: ${text.length - BODY_LIMIT} more characters]` : text,
    truncated: cut,
    html,
  }
}

/** One message, in full, cut to `BODY_LIMIT`. */
export async function read(tokens: GoogleTokens, id: string): Promise<GoogleOutcome<MailMessage>> {
  const fetched = await authorizedJson(tokens, endpoint(`messages/${encodeURIComponent(id)}`, { format: 'full' }))
  if (!fetched.ok) return fetched
  return { ok: true, value: messageOf(id, fetched.value) }
}

/** A body read past the cut: the text itself, and where more of it starts. */
export interface MailBody {
  id: string
  text: string
  html: boolean
  /** True when more of a text body is left, at `nextOffset`. */
  truncated: boolean
  nextOffset?: number
}

/**
 * One message's body beyond the `BODY_LIMIT` the thread draws. A text body comes in
 * `BODY_PAGE` chunks so a whole message is reachable without ever handing a
 * newsletter to the context window; an HTML body comes whole, since half a document
 * is not a document and the frame that draws it cannot stitch two halves.
 */
export async function readBody(
  tokens: GoogleTokens,
  id: string,
  offset = 0,
): Promise<GoogleOutcome<MailBody>> {
  const fetched = await authorizedJson(tokens, endpoint(`messages/${encodeURIComponent(id)}`, { format: 'full' }))
  if (!fetched.ok) return fetched
  const payload = (fetched.value as { payload?: unknown }).payload
  const { text, html } = plainText(payload)
  if (html) return { ok: true, value: { id, text, html, truncated: false } }
  const start = Math.max(0, Math.min(offset, text.length))
  const end = Math.min(start + BODY_PAGE, text.length)
  return {
    ok: true,
    value: { id, text: text.slice(start, end), html, truncated: end < text.length, ...(end < text.length ? { nextOffset: end } : {}) },
  }
}

/** The inbox, a page at a time: `q: 'in:inbox'` with Gmail's own cursor. */
export async function listInbox(
  tokens: GoogleTokens,
  options: InboxQuery = {},
): Promise<GoogleOutcome<InboxPage>> {
  const query: Record<string, string> = { q: inboxQuery(options), maxResults: String(options.limit ?? 20) }
  if (options.pageToken) query.pageToken = options.pageToken

  const listed = await authorizedJson(tokens, endpoint('messages', query))
  if (!listed.ok) return listed

  const found = idsOf(listed.value)
  const summaries = found.length === 0
    ? ({ ok: true, value: [] } as GoogleOutcome<MailSummary[]>)
    : await summariesFor(tokens, found)
  if (!summaries.ok) return summaries

  const next = asString((listed.value as { nextPageToken?: unknown }).nextPageToken)
  return { ok: true, value: { messages: summaries.value, ...(next ? { nextPageToken: next } : {}) } }
}

/** How much unread arrived since a moment, and whether it was more than was counted. */
export interface UnreadCount {
  count: number
  /** True when Gmail has more than `count` matches, so the number is a floor. */
  more: boolean
}

/**
 * The unread mail in the inbox newer than a moment — what the sidebar's badge
 * counts. One `messages.list` and the ids it answers with; no summaries, since
 * only the number matters. `sinceMs` of zero counts every unread in the inbox,
 * which is what a first look (no watermark yet) means.
 */
export async function unreadSince(
  tokens: GoogleTokens,
  sinceMs: number,
  limit = 99,
): Promise<GoogleOutcome<UnreadCount>> {
  const seconds = Math.floor(sinceMs / 1000)
  const q = seconds > 0 ? `in:inbox is:unread after:${seconds}` : 'in:inbox is:unread'
  const listed = await authorizedJson(tokens, endpoint('messages', { q, maxResults: String(limit) }))
  if (!listed.ok) return listed
  const next = asString((listed.value as { nextPageToken?: unknown }).nextPageToken)
  return { ok: true, value: { count: idsOf(listed.value).length, more: Boolean(next) } }
}

/** One thread, every message in it, bodies and all. */
export async function readThread(tokens: GoogleTokens, threadId: string): Promise<GoogleOutcome<MailThread>> {
  const got = await authorizedJson(tokens, endpoint(`threads/${encodeURIComponent(threadId)}`, { format: 'full' }))
  if (!got.ok) return got
  const entries = (got.value as { messages?: unknown }).messages
  const list = Array.isArray(entries) ? entries : []
  return {
    ok: true,
    value: {
      id: threadId,
      messages: list.map((entry, index) =>
        messageOf(asString((entry as { id?: unknown }).id) ?? `${threadId}-${index}`, entry),
      ),
    },
  }
}

/** A label change on one message — what archive, read and the label edits all are. */
export async function modifyMessage(
  tokens: GoogleTokens,
  access: GoogleAccess,
  id: string,
  change: { add?: string[]; remove?: string[] },
  accountName?: string,
): Promise<GoogleOutcome<{ id: string }>> {
  const denied = allowed(access, 'modify', accountName)
  if (denied) return denied

  const changed = await authorizedJson(tokens, endpoint(`messages/${encodeURIComponent(id)}/modify`), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ...(change.add && change.add.length > 0 ? { addLabelIds: change.add } : {}),
      ...(change.remove && change.remove.length > 0 ? { removeLabelIds: change.remove } : {}),
    }),
  }, accountName)
  if (!changed.ok) return changed
  return { ok: true, value: { id } }
}

/** Out of the inbox, kept — `INBOX` is a label like any other. */
export function archive(tokens: GoogleTokens, access: GoogleAccess, id: string, accountName?: string): Promise<GoogleOutcome<{ id: string }>> {
  return modifyMessage(tokens, access, id, { remove: ['INBOX'] }, accountName)
}

/** Read or unread: `UNREAD` present means unread. */
export function setRead(
  tokens: GoogleTokens,
  access: GoogleAccess,
  id: string,
  read: boolean,
  accountName?: string,
): Promise<GoogleOutcome<{ id: string }>> {
  return modifyMessage(tokens, access, id, read ? { remove: ['UNREAD'] } : { add: ['UNREAD'] }, accountName)
}

/**
 * To the bin. Gmail's `trash` rather than its `delete`: the message leaves the
 * inbox and stays in the account, recoverable for thirty days. `messages.delete`
 * would be gone for good and needs the full-mail scope, which the grant never
 * asks for — so there is deliberately no function here that calls it.
 */
export async function trashMessage(
  tokens: GoogleTokens,
  access: GoogleAccess,
  id: string,
  accountName?: string,
): Promise<GoogleOutcome<{ id: string }>> {
  const denied = allowed(access, 'modify', accountName)
  if (denied) return denied

  const trashed = await authorizedJson(tokens, endpoint(`messages/${encodeURIComponent(id)}/trash`), {
    method: 'POST',
  }, accountName)
  if (!trashed.ok) return trashed
  return { ok: true, value: { id } }
}

/**
 * The moves one message answers to, and the words each is said in. Declared once
 * so the agent's tool, the web screen and the permission prompt all offer the
 * same four and call them the same thing.
 */
export const MAIL_OPERATIONS = ['archive', 'read', 'unread', 'trash'] as const

export type MailOperation = (typeof MAIL_OPERATIONS)[number]

export function isMailOperation(value: string): value is MailOperation {
  return (MAIL_OPERATIONS as readonly string[]).includes(value)
}

const MAIL_OPERATION_WORDS: Record<MailOperation, (id: string) => string> = {
  archive: (id) => `Archived ${id}.`,
  read: (id) => `Marked ${id} as read.`,
  unread: (id) => `Marked ${id} as unread.`,
  trash: (id) => `Moved ${id} to the bin.`,
}

/**
 * One move on one message, and the sentence it answers with when it lands. The
 * single place both the agent's `gmail_modify` and the web Email screen reach for
 * it, so the call a move makes and the words it reports cannot drift apart.
 */
export async function applyMailOperation(
  tokens: GoogleTokens,
  access: GoogleAccess,
  id: string,
  op: MailOperation,
  accountName?: string,
): Promise<GoogleOutcome<string>> {
  const done =
    op === 'archive'
      ? await archive(tokens, access, id, accountName)
      : op === 'trash'
        ? await trashMessage(tokens, access, id, accountName)
        : await setRead(tokens, access, id, op === 'read', accountName)
  if (!done.ok) return done
  return { ok: true, value: MAIL_OPERATION_WORDS[op](id) }
}

/**
 * A header value as RFC 2047 requires it: as written when it is ASCII, and an
 * encoded word when it is not. A raw accented subject is not legal in a header,
 * and arrives at the other end mangled.
 */
function encodeHeader(value: string): string {
  if (!/[^\x20-\x7e]/.test(value)) return value
  return `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`
}

/** Base64 in seventy-six-character lines, the width RFC 2045 asks a body for. */
function wrapBase64(text: string): string {
  const lines: string[] = []
  for (let index = 0; index < text.length; index += 76) lines.push(text.slice(index, index + 76))
  return lines.join('\r\n')
}

/** A message Gmail will carry, as RFC 822 in the base64url the API takes. */
function rawMessage(mail: { to: string; subject: string; body: string }): string {
  // Newlines in a header are how a value becomes a second header; an address or a
  // subject is one line, so any it carries is folded away rather than passed on.
  const oneLine = (value: string): string => value.replace(/[\r\n]+/g, ' ').trim()
  const headers = [
    `To: ${oneLine(mail.to)}`,
    `Subject: ${encodeHeader(oneLine(mail.subject))}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    // The body is UTF-8 and declared as such, so it is base64 rather than 8-bit:
    // a body sent as raw bytes with no encoding is not one every relay will carry.
    'Content-Transfer-Encoding: base64',
  ]
  const body = wrapBase64(Buffer.from(mail.body, 'utf8').toString('base64'))
  return Buffer.from([...headers, '', body].join('\r\n'), 'utf8').toString('base64url')
}

/** A draft, written and left in Drafts — nothing is sent by this call. */
export async function createDraft(
  tokens: GoogleTokens,
  access: GoogleAccess,
  draft: DraftInput,
  accountName?: string,
): Promise<GoogleOutcome<{ id: string }>> {
  const denied = allowed(access, 'compose', accountName)
  if (denied) return denied

  const created = await authorizedJson(tokens, endpoint('drafts'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      message: { raw: rawMessage(draft), ...(draft.threadId ? { threadId: draft.threadId } : {}) },
    }),
  }, accountName)
  if (!created.ok) return created
  const id = asString((created.value as { id?: unknown }).id)
  return id
    ? { ok: true, value: { id } }
    : { ok: false, error: 'Gmail created a draft without saying which one.' }
}

/** A message sent as the account. The only call here that leaves the account. */
export async function sendMessage(
  tokens: GoogleTokens,
  access: GoogleAccess,
  mail: { to: string; subject: string; body: string; threadId?: string },
  accountName?: string,
): Promise<GoogleOutcome<{ id: string }>> {
  const denied = allowed(access, 'send', accountName)
  if (denied) return denied

  const sent = await authorizedJson(tokens, endpoint('messages/send'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    // The thread id is what Gmail threads on: a reply sent without it starts a
    // conversation of its own instead of landing under the one it answers.
    body: JSON.stringify({ raw: rawMessage(mail), ...(mail.threadId ? { threadId: mail.threadId } : {}) }),
  }, accountName)
  if (!sent.ok) return sent
  const id = asString((sent.value as { id?: unknown }).id)
  return id
    ? { ok: true, value: { id } }
    : { ok: false, error: 'Gmail sent the message without saying which one.' }
}

/** Who the grant belongs to, read off the profile: the proof `connect` shows. */
export async function profile(tokens: GoogleTokens): Promise<GoogleOutcome<string>> {
  const got = await authorizedJson(tokens, endpoint('profile'))
  if (!got.ok) return got
  const address = asString((got.value as { emailAddress?: unknown }).emailAddress)
  return address ? { ok: true, value: address } : { ok: false, error: 'Gmail did not say which address this is.' }
}
