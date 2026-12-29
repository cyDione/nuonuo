/** In-memory stand-ins for the Telegram Bot API and the Gmail API (tests and local end-to-end runs). */
import { createCipheriv, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function serve(handler: (req: Request) => Promise<Response>, port: number): Promise<Server> {
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c
    const response = await handler(new Request(`http://127.0.0.1:${port}${req.url}`, { method: req.method, headers: req.headers as Record<string, string>, ...(raw ? { body: raw } : {}) }))
    res.writeHead(response.status, Object.fromEntries(response.headers)).end(Buffer.from(await response.arrayBuffer()))
  })
  return new Promise(resolve => server.listen(port, '127.0.0.1', () => resolve(server)))
}

export class FakeTelegram {
  readonly token = '123:test'
  readonly bot = { id: 999, is_bot: true, username: 'my_agent_bot', first_name: 'Agent' }
  private updates: { update_id: number; message?: unknown; callback_query?: unknown }[] = []
  private seq = 1
  private msg = 1
  sent: { chat_id: number; text: string; message_thread_id?: number; message_id?: number; reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] } }[] = []
  edits: { chat_id: number; message_id: number; text: string }[] = []
  answered: { callback_query_id: string; text?: string }[] = []

  /** A user presses an inline button under one of the bot's messages. */
  press(from: { id: number; username?: string }, data: string, chatId: number = from.id) {
    this.updates.push({ update_id: this.seq++, callback_query: { id: `cb${this.seq}`, from: { is_bot: false, first_name: 'u', ...from }, data, message: { message_id: 1, date: 0, chat: { id: chatId, type: 'private' } } } })
  }

  /** A user writes to the bot. */
  say(from: { id: number; username?: string; is_bot?: boolean }, text: string, chat: { id: number; type: 'private' | 'group'; title?: string } = { id: from.id, type: 'private' }) {
    this.updates.push({ update_id: this.seq++, message: { message_id: this.msg++, date: Math.floor(Date.now() / 1000), text, from: { is_bot: false, first_name: from.username ?? 'u', ...from }, chat } })
  }

  /** A user sends a photo (with an optional caption). */
  photo(from: { id: number; username?: string }, bytes: Uint8Array, caption = '') {
    const id = `ph${this.msg}`
    this.files.set(id, bytes)
    this.updates.push({ update_id: this.seq++, message: { message_id: this.msg++, date: Math.floor(Date.now() / 1000), ...(caption ? { caption } : {}), photo: [{ file_id: 'small', file_size: 10 }, { file_id: id, file_size: bytes.byteLength }],
      from: { is_bot: false, first_name: from.username ?? 'u', ...from }, chat: { id: from.id, type: 'private' } } })
  }
  private files = new Map<string, Uint8Array>()

  fetch: typeof fetch = async (input, init) => this.handle(new Request(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, init))
  listen(port: number) { return serve(r => this.handle(r), port) }

  private async handle(req: Request): Promise<Response> {
    const file = /\/file\/bot([^/]+)\/photos\/(\w+)\.jpg$/.exec(new URL(req.url).pathname)
    if (file) return file[1] === this.token && this.files.has(file[2]!) ? new Response(this.files.get(file[2]!)!.slice(), { headers: { 'content-type': 'image/jpeg' } }) : new Response('', { status: 404 })
    const m = /\/bot([^/]+)\/(\w+)$/.exec(new URL(req.url).pathname)
    if (!m || m[1] !== this.token) return json({ ok: false, error_code: 401, description: 'Unauthorized' }, 401)
    const body = await req.json().catch(() => ({})) as Record<string, any>
    switch (m[2]) {
      case 'getMe': return json({ ok: true, result: this.bot })
      case 'getUpdates': {
        if (body.offset) this.updates = this.updates.filter(u => u.update_id >= body.offset)
        if (!this.updates.length && body.timeout) await new Promise(r => setTimeout(r, Math.min(body.timeout * 1000, 300)))
        return json({ ok: true, result: this.updates })
      }
      case 'sendMessage': { const message_id = this.msg++; this.sent.push({ ...body, message_id } as any); return json({ ok: true, result: { message_id } }) }
      case 'editMessageText': this.edits.push(body as any); return json({ ok: true, result: true })
      case 'answerCallbackQuery': this.answered.push(body as any); return json({ ok: true, result: true })
      case 'getFile': return this.files.has(body.file_id) ? json({ ok: true, result: { file_id: body.file_id, file_path: `photos/${body.file_id}.jpg` } }) : json({ ok: false, error_code: 400, description: 'file not found' }, 400)
      default: return json({ ok: false, error_code: 404, description: 'Not Found' }, 404)
    }
  }
}

interface FakeMail { id: string; threadId: string; from: string; to: string; cc?: string; subject: string; body: string; labelIds: string[]; messageId: string; date: number; headers?: Record<string, string> }

export class FakeGmail {
  email = 'me@example.com'
  mails: FakeMail[] = []
  drafts: { id: string; threadId?: string; raw: string }[] = []
  labels = [{ id: 'INBOX', name: 'INBOX' }, { id: 'Label_7', name: 'nuonuo' }]
  private history: { id: number; added?: string; labelAdded?: { id: string; labels: string[] } }[] = []
  private historyId = 100
  issuedCode = 'auth-code-1'
  refreshToken = 'refresh-1'
  revoked: string[] = []
  /** Status codes returned by the next `threads.get` calls (0 = network failure); empty = normal. */
  threadFailures: number[] = []
  /** When set, every authorized Gmail API request returns this status (e.g. 401 revoked, 403 forbidden). */
  apiStatus: number | undefined
  /** Every Gmail API path requested (to assert zero reads after revocation/account change). */
  requests: string[] = []
  events: { id: string; summary: string; start: { dateTime?: string; date?: string }; end: { dateTime?: string; date?: string }; location?: string }[] = [
    { id: 'e1', summary: '周会', start: { dateTime: '2026-11-12T02:00:00Z' }, end: { dateTime: '2026-11-12T03:00:00Z' } },
    { id: 'e2', summary: '年假', start: { date: '2026-11-13' }, end: { date: '2026-11-14' } },
  ]

  /** A mail arrives. */
  receive(from: string, subject: string, body: string, opts: { threadId?: string; labels?: string[]; to?: string; cc?: string; date?: number; headers?: Record<string, string>; id?: string } = {}): FakeMail {
    const id = opts.id ?? `m${this.mails.length + 1}`
    const mail: FakeMail = { id, threadId: opts.threadId ?? `t${this.mails.length + 1}`, from, to: opts.to ?? this.email, ...(opts.cc ? { cc: opts.cc } : {}), subject, body, labelIds: ['INBOX', ...(opts.labels ?? [])], messageId: `<${id}@mail>`, date: opts.date ?? Date.now(), ...(opts.headers ? { headers: opts.headers } : {}) }
    this.mails.push(mail)
    this.history.push({ id: ++this.historyId, added: id })
    return mail
  }

  /** A message the owner sent (SENT, never a draft). */
  sent(to: string, subject: string, body: string, opts: { threadId?: string; date?: number; cc?: string; headers?: Record<string, string>; id?: string } = {}): FakeMail {
    const id = opts.id ?? `m${this.mails.length + 1}`
    const threadId = opts.threadId ?? `t${this.mails.length + 1}`
    const mail: FakeMail = { id, threadId, from: `Me <${this.email}>`, to, ...(opts.cc ? { cc: opts.cc } : {}), subject, body, labelIds: ['SENT'], messageId: `<${id}@mail>`, date: opts.date ?? Date.now(), ...(opts.headers ? { headers: opts.headers } : {}) }
    this.mails.push(mail)
    this.history.push({ id: ++this.historyId, added: id })
    return mail
  }

  /** An unsent draft in a thread; drafts never count as a sent mail or a reply. */
  draft(threadId: string, to: string, subject: string, body: string, opts: { date?: number; id?: string } = {}): FakeMail {
    const id = opts.id ?? `m${this.mails.length + 1}`
    const mail: FakeMail = { id, threadId, from: `Me <${this.email}>`, to, subject, body, labelIds: ['DRAFT'], messageId: `<${id}@mail>`, date: opts.date ?? Date.now() }
    this.mails.push(mail)
    return mail
  }

  /** Switches the signed-in account (the next /profile returns it). */
  switchAccount(email: string) { this.email = email }

  label(mailId: string, labelId: string) {
    this.mails.find(m => m.id === mailId)!.labelIds.push(labelId)
    this.history.push({ id: ++this.historyId, labelAdded: { id: mailId, labels: [labelId] } })
  }

  fetch: typeof fetch = async (input, init) => this.handle(new Request(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, init))
  listen(port: number) { return serve(r => this.handle(r), port) }

  private message(m: FakeMail, format: string) {
    const headers = [['From', m.from], ['To', m.to], ...(m.cc ? [['Cc', m.cc]] : []), ['Subject', m.subject], ['Date', new Date(m.date).toUTCString()], ['Message-ID', m.messageId], ...Object.entries(m.headers ?? {})].map(([name, value]) => ({ name, value }))
    return { id: m.id, threadId: m.threadId, labelIds: m.labelIds, snippet: m.body.slice(0, 80), internalDate: String(m.date),
      payload: format === 'full' ? { mimeType: 'multipart/alternative', headers, parts: [{ mimeType: 'text/plain', body: { data: Buffer.from(m.body).toString('base64url') } }] } : { headers } }
  }

  private async handle(req: Request): Promise<Response> {
    const url = new URL(req.url)
    if (url.pathname === '/revoke') { this.revoked.push(new URLSearchParams(await req.text()).get('token') ?? ''); return json({}) }
    if (url.pathname.endsWith('/token')) {
      const form = new URLSearchParams(await req.text())
      if (form.get('grant_type') === 'authorization_code') {
        return form.get('code') === this.issuedCode ? json({ access_token: 'access-1', refresh_token: this.refreshToken, expires_in: 3600 }) : json({ error: 'invalid_grant' }, 400)
      }
      return form.get('refresh_token') === this.refreshToken ? json({ access_token: 'access-2', expires_in: 3600 }) : json({ error: 'invalid_grant' }, 400)
    }
    if (!(req.headers.get('authorization') ?? '').startsWith('Bearer access-')) return json({ error: { code: 401 } }, 401)
    const cal = /\/calendar\/v3\/calendars\/primary\/events$/.exec(url.pathname)
    if (cal && req.method === 'GET') return json({ items: this.events.filter(e => (e.start.dateTime ?? e.start.date!) < url.searchParams.get('timeMax')! && (e.end.dateTime ?? e.end.date!) > url.searchParams.get('timeMin')!.slice(0, 10)) })
    if (cal && req.method === 'POST') {
      const body = await req.json() as (typeof this.events)[number]
      const event = { ...body, id: `e${this.events.length + 1}` }
      this.events.push(event)
      return json({ id: event.id, htmlLink: `https://calendar.google.com/event?eid=${event.id}` })
    }
    const p = url.pathname.replace(/^\/gmail\/v1\/users\/me/, '')
    this.requests.push(`${req.method} ${p}`)
    if (this.apiStatus !== undefined) return json({ error: { code: this.apiStatus } }, this.apiStatus)
    if (p === '/profile') return json({ emailAddress: this.email, historyId: String(this.historyId) })
    if (p === '/labels') return json({ labels: this.labels })
    if (p === '/history') {
      const start = Number(url.searchParams.get('startHistoryId'))
      const items = this.history.filter(h => h.id > start).map(h => h.added ? { messagesAdded: [{ message: { id: h.added } }] } : { labelsAdded: [{ message: { id: h.labelAdded!.id }, labelIds: h.labelAdded!.labels }] })
      return json({ history: items, historyId: String(this.historyId) })
    }
    if (p === '/messages') {
      const q = (url.searchParams.get('q') ?? '').toLowerCase()
      return json({ messages: this.mails.filter(m => !q || `${m.from} ${m.subject} ${m.body}`.toLowerCase().includes(q.replace(/^from:/, ''))).map(m => ({ id: m.id, threadId: m.threadId })) })
    }
    const tm = /^\/threads\/([^/]+)$/.exec(p)
    if (tm && req.method === 'GET') {
      if (this.threadFailures.length) {
        const status = this.threadFailures.shift()!
        if (status === 0) throw new TypeError('fake gmail network failure')
        return json({ error: { code: status } }, status)
      }
      const threadId = decodeURIComponent(tm[1]!)
      const list = this.mails.filter(x => x.threadId === threadId)
      if (!list.length) return json({ error: { code: 404 } }, 404)
      const format = url.searchParams.get('format') ?? 'metadata'
      return json({ id: threadId, historyId: String(this.historyId), messages: list.map(m => this.message(m, format)) })
    }
    const mm = /^\/messages\/(\w+)$/.exec(p)
    if (mm) {
      const m = this.mails.find(x => x.id === mm[1])
      return m ? json(this.message(m, url.searchParams.get('format') ?? 'full')) : json({ error: { code: 404 } }, 404)
    }
    if (p === '/drafts' && req.method === 'POST') {
      const body = await req.json() as { message: { raw: string; threadId?: string } }
      const draft = { id: `d${this.drafts.length + 1}`, raw: Buffer.from(body.message.raw, 'base64url').toString('utf8'), ...(body.message.threadId ? { threadId: body.message.threadId } : {}) }
      this.drafts.push(draft)
      return json({ id: draft.id, message: { id: `dm${this.drafts.length}` } })
    }
    return json({ error: { code: 404, message: `fake gmail: ${req.method} ${p}` } }, 404)
  }
}


/** A WebSocket stand-in: the test plays the server side (`deliver`, `sent`). It opens on the next tick. */
export class FakeSocket {
  binaryType = 'blob'
  sent: (string | Uint8Array)[] = []
  closed: number | undefined
  private listeners: Record<string, ((e: any) => void)[]> = {}
  onSend: ((data: string | Uint8Array) => void) | undefined
  constructor(readonly url: string) { setTimeout(() => this.emit('open', {}), 0) }
  addEventListener(type: string, fn: (e: any) => void) { (this.listeners[type] ??= []).push(fn) }
  private emit(type: string, e: unknown) { for (const fn of this.listeners[type] ?? []) fn(e) }
  send(data: string | ArrayBufferLike | Uint8Array) {
    const d = typeof data === 'string' ? data : new Uint8Array(data as ArrayBuffer)
    this.sent.push(d)
    this.onSend?.(d)
  }
  close(code = 1000) { if (this.closed !== undefined) return; this.closed = code; setTimeout(() => this.emit('close', { code }), 0) }
  /** The server sends a frame. */
  deliver(data: string | Uint8Array) { this.emit('message', { data: typeof data === 'string' ? data : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) }) }
}

/** The Feishu Open Platform: token, bot info, the long-connection endpoint and the IM API. */
export class FakeFeishu {
  readonly appId = 'cli_test'
  readonly appSecret = 'secret'
  readonly botId = 'ou_bot'
  sockets: FakeSocket[] = []
  sent: { chat?: string; replyTo?: string; msgType: string; content: any; id: string }[] = []
  patched: { id: string; content: any }[] = []
  private n = 1
  fetch: typeof fetch = async (input, init) => this.handle(new Request(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, init))
  socket = (url: string) => { const s = new FakeSocket(url); this.sockets.push(s); return s as unknown as import('@nuonuo/plugin-sdk').SocketLike }

  private async handle(req: Request): Promise<Response> {
    const url = new URL(req.url)
    const body = req.method === 'GET' ? {} : await req.json().catch(() => ({})) as Record<string, any>
    const authed = req.headers.get('authorization') === 'Bearer t-token'
    if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal')
      return body.app_id === this.appId && body.app_secret === this.appSecret ? json({ code: 0, tenant_access_token: 't-token', expire: 7200 }) : json({ code: 10014, msg: 'app secret invalid' })
    if (url.pathname === '/callback/ws/endpoint') return json({ code: 0, data: { URL: 'wss://fake-feishu.local/ws?device_id=d1&service_id=33', ClientConfig: { PingInterval: 120 } } })
    if (!authed) return json({ code: 99991663, msg: 'invalid token' })
    if (url.pathname === '/open-apis/bot/v3/info') return json({ code: 0, bot: { open_id: this.botId, app_name: '糯糯' } })
    if (url.pathname === '/open-apis/im/v1/messages' && req.method === 'POST') {
      if (body.receive_id === 'oc_gone') return json({ code: 230002, msg: 'bot is not in the chat' })
      const id = `om_out${this.n++}`; this.sent.push({ chat: body.receive_id, msgType: body.msg_type, content: JSON.parse(body.content), id }); return json({ code: 0, data: { message_id: id } })
    }
    const reply = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/reply$/.exec(url.pathname)
    if (reply) { const id = `om_out${this.n++}`; this.sent.push({ replyTo: reply[1]!, msgType: body.msg_type, content: JSON.parse(body.content), id }); return json({ code: 0, data: { message_id: id } }) }
    const patch = /^\/open-apis\/im\/v1\/messages\/([^/]+)$/.exec(url.pathname)
    if (patch && req.method === 'PATCH') { this.patched.push({ id: patch[1]!, content: JSON.parse(body.content) }); return json({ code: 0 }) }
    return json({ code: 404, msg: 'not found' }, 404)
  }
}

/** Discord: the REST API and the Gateway (op 10 Hello → identify → READY). */
export class FakeDiscord {
  readonly token = 'discord-token'
  readonly botId = '9000'
  sockets: FakeSocket[] = []
  identified: any[] = []
  sent: { channel: string; content: string; components?: any[]; id: string }[] = []
  edits: { channel: string; id: string; content: string; components?: any[] }[] = []
  callbacks: { id: string; body: any }[] = []
  private n = 1
  private s = 1
  fetch: typeof fetch = async (input, init) => this.handle(new Request(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, init))
  socket = (url: string) => {
    const ws = new FakeSocket(url)
    this.sockets.push(ws)
    setTimeout(() => ws.deliver(JSON.stringify({ op: 10, d: { heartbeat_interval: 45_000 } })), 1)
    ws.onSend = data => {
      const msg = JSON.parse(String(data))
      if (msg.op === 2) { this.identified.push(msg.d); ws.deliver(JSON.stringify({ op: 0, s: this.s++, t: 'READY', d: { user: { id: this.botId, username: 'nuonuo-bot' }, session_id: 's' } })) }
      if (msg.op === 1) ws.deliver(JSON.stringify({ op: 11 }))
    }
    return ws as unknown as import('@nuonuo/plugin-sdk').SocketLike
  }
  dispatch(t: string, d: unknown) { this.sockets.at(-1)!.deliver(JSON.stringify({ op: 0, s: this.s++, t, d })) }

  private async handle(req: Request): Promise<Response> {
    if (req.headers.get('authorization') !== `Bot ${this.token}`) return json({ message: '401: Unauthorized' }, 401)
    const path = new URL(req.url).pathname.replace(/^\/api\/v10/, '')
    const body = req.method === 'GET' ? {} : await req.json().catch(() => ({})) as Record<string, any>
    let m = /^\/channels\/(\d+)\/messages$/.exec(path)
    if (m && req.method === 'POST') {
      if (m[1] === '404') return json({ message: 'Unknown Channel' }, 404)
      const id = `${8000 + this.n++}`; this.sent.push({ channel: m[1]!, content: body.content, components: body.components, id }); return json({ id })
    }
    m = /^\/channels\/(\d+)\/messages\/(\d+)$/.exec(path)
    if (m && req.method === 'PATCH') { this.edits.push({ channel: m[1]!, id: m[2]!, content: body.content, components: body.components }); return json({ id: m[2] }) }
    m = /^\/interactions\/(\w+)\/([\w.-]+)\/callback$/.exec(path)
    if (m) { this.callbacks.push({ id: m[1]!, body }); return new Response(null, { status: 204 }) }
    return json({ message: 'Not Found' }, 404)
  }
}

/** WeCom's intelligent-bot long connection: subscribe, ping and aibot_send_msg are answered by req_id. */
export class FakeWeCom {
  readonly botId = 'bot_test'
  readonly secret = 'wecom-secret'
  sockets: FakeSocket[] = []
  sent: { chatid: string; content: string }[] = []
  socket = (url: string) => {
    const ws = new FakeSocket(url)
    this.sockets.push(ws)
    ws.onSend = data => {
      const f = JSON.parse(String(data))
      const ok = (extra: Record<string, unknown> = {}) => setTimeout(() => ws.deliver(JSON.stringify({ headers: { req_id: f.headers.req_id }, errcode: 0, errmsg: 'ok', ...extra })), 0)
      if (f.cmd === 'aibot_subscribe') return f.body.secret === this.secret ? ok() : setTimeout(() => ws.deliver(JSON.stringify({ headers: { req_id: f.headers.req_id }, errcode: 40001, errmsg: 'invalid secret' })), 0)
      if (f.cmd === 'ping') return ok()
      if (f.cmd === 'aibot_send_msg') { this.sent.push({ chatid: f.body.chatid, content: f.body.markdown.content }); return ok() }
    }
    return ws as unknown as import('@nuonuo/plugin-sdk').SocketLike
  }
  private n = 1
  /** A user writes to the bot (in a group the text starts with the @mention). */
  say(user: string, text: string, group?: string) {
    this.sockets.at(-1)!.deliver(JSON.stringify({ cmd: 'aibot_msg_callback', headers: { req_id: `cb${this.n}` }, body: {
      msgid: `msg${this.n++}`, aibotid: this.botId, chattype: group ? 'group' : 'single', ...(group ? { chatid: group } : {}), from: { userid: user }, msgtype: 'text', text: { content: group ? `@糯糯 ${text}` : text }, create_time: Math.floor(Date.now() / 1000) } }))
  }
  /** A user sends a picture: WeCom hosts it encrypted with a key of its own, sent along in the frame. */
  image(user: string, bytes: Uint8Array) {
    const key = randomBytes(32)
    const pad = 32 - (bytes.byteLength % 32)
    const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16))
    cipher.setAutoPadding(false)
    const url = `https://fake-wecom.local/img/${this.n}`
    this.files.set(url, Buffer.concat([cipher.update(Buffer.concat([Buffer.from(bytes), Buffer.alloc(pad, pad)])), cipher.final()]))
    this.sockets.at(-1)!.deliver(JSON.stringify({ cmd: 'aibot_msg_callback', headers: { req_id: `cb${this.n}` }, body: {
      msgid: `msg${this.n++}`, aibotid: this.botId, chattype: 'single', from: { userid: user }, msgtype: 'image', image: { url, aeskey: key.toString('base64') }, create_time: Math.floor(Date.now() / 1000) } }))
  }
  private files = new Map<string, Buffer>()
  fetch: typeof fetch = async input => {
    const file = this.files.get(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    return file ? new Response(new Uint8Array(file)) : new Response('', { status: 404 })
  }
}

/** DingTalk: the Stream gateway, the access token and the robot send APIs. */
export class FakeDingTalk {
  readonly clientId = 'ding_test'
  readonly clientSecret = 'ding-secret'
  sockets: FakeSocket[] = []
  acks: string[] = []
  sent: { to: string; text: string }[] = []
  private n = 1
  fetch: typeof fetch = async (input, init) => this.handle(new Request(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, init))
  socket = (url: string) => {
    const ws = new FakeSocket(url)
    this.sockets.push(ws)
    ws.onSend = data => { const f = JSON.parse(String(data)); if (f.headers?.messageId) this.acks.push(String(f.headers.messageId)) }
    return ws as unknown as import('@nuonuo/plugin-sdk').SocketLike
  }
  /** A user writes to the robot, privately or (with @) in a group. */
  say(staffId: string, text: string, opts: { group?: string; mention?: boolean } = {}) {
    const id = this.n++
    this.sockets.at(-1)!.deliver(JSON.stringify({ specVersion: '1.0', type: 'CALLBACK', headers: { topic: '/v1.0/im/bot/messages/get', messageId: `m${id}` }, data: JSON.stringify({
      conversationId: opts.group ?? `cid_dm_${staffId}`, conversationType: opts.group ? '2' : '1', senderStaffId: staffId, senderNick: `nick${staffId}`, isInAtList: opts.group ? Boolean(opts.mention) : undefined,
      msgtype: 'text', text: { content: ` ${text}` }, msgId: `msg${id}`, robotCode: this.clientId, createAt: Date.now(), ...(opts.group ? { conversationTitle: '家' } : {}) }) }))
  }
  /** A user sends a picture privately; it is fetched with its downloadCode. */
  picture(staffId: string, bytes: Uint8Array) {
    const id = this.n++
    this.files.set(`dc${id}`, bytes)
    this.sockets.at(-1)!.deliver(JSON.stringify({ specVersion: '1.0', type: 'CALLBACK', headers: { topic: '/v1.0/im/bot/messages/get', messageId: `m${id}` }, data: JSON.stringify({
      conversationId: `cid_dm_${staffId}`, conversationType: '1', senderStaffId: staffId, msgtype: 'picture', content: { downloadCode: `dc${id}` }, msgId: `msg${id}`, robotCode: this.clientId, createAt: Date.now() }) }))
  }
  private files = new Map<string, Uint8Array>()

  private async handle(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname
    const body = await req.json().catch(() => ({})) as Record<string, any>
    const file = /^\/files\/(\w+)$/.exec(path)
    if (file) return this.files.has(file[1]!) ? new Response(this.files.get(file[1]!)!.slice(), { headers: { 'content-type': 'image/png' } }) : new Response('', { status: 404 })
    if (path === '/v1.0/oauth2/accessToken') return body.appSecret === this.clientSecret ? json({ accessToken: 'dt-token', expireIn: 7200 }) : json({ code: 'invalidClientIdOrSecret', message: 'bad secret' }, 400)
    if (path === '/v1.0/gateway/connections/open') return json({ endpoint: 'wss://fake-dingtalk.local/connect', ticket: 't1' })
    if (req.headers.get('x-acs-dingtalk-access-token') !== 'dt-token') return json({ code: 'InvalidAuthentication', message: 'no token' }, 401)
    if (path === '/v1.0/robot/oToMessages/batchSend') { this.sent.push({ to: `@${body.userIds[0]}`, text: JSON.parse(body.msgParam).text }); return json({ processQueryKey: `q${this.n++}` }) }
    if (path === '/v1.0/robot/messageFiles/download') return body.robotCode === this.clientId && this.files.has(body.downloadCode) ? json({ downloadUrl: `https://fake-dingtalk.local/files/${body.downloadCode}` }) : json({ code: 'invalidDownloadCode', message: 'bad code' }, 400)
    if (path === '/v1.0/robot/groupMessages/send') { this.sent.push({ to: body.openConversationId, text: JSON.parse(body.msgParam).text }); return json({ processQueryKey: `q${this.n++}` }) }
    return json({ code: 'NotFound', message: path }, 404)
  }
}

/** Slack: auth.test, apps.connections.open (Socket Mode), chat.postMessage and chat.update. */
export class FakeSlack {
  readonly botToken = 'xoxb-test'
  readonly appToken = 'xapp-test'
  readonly botId = 'UBOT'
  sockets: FakeSocket[] = []
  acks: string[] = []
  sent: { channel: string; text: string; thread_ts?: string; blocks?: any[]; ts: string }[] = []
  updates: { channel: string; ts: string; text: string }[] = []
  private n = 1
  fetch: typeof fetch = async (input, init) => this.handle(new Request(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, init))
  socket = (url: string) => {
    const ws = new FakeSocket(url)
    this.sockets.push(ws)
    setTimeout(() => ws.deliver(JSON.stringify({ type: 'hello' })), 1)
    ws.onSend = data => { const f = JSON.parse(String(data)); if (f.envelope_id) this.acks.push(f.envelope_id) }
    return ws as unknown as import('@nuonuo/plugin-sdk').SocketLike
  }
  envelope(type: string, payload: unknown) { this.sockets.at(-1)!.deliver(JSON.stringify({ type, envelope_id: `env${this.n++}`, payload })) }

  private async handle(req: Request): Promise<Response> {
    const method = new URL(req.url).pathname.split('/').pop()
    const token = req.headers.get('authorization')?.replace(/^Bearer /, '')
    const body = await req.json().catch(() => ({})) as Record<string, any>
    if (method === 'apps.connections.open') return json(token === this.appToken ? { ok: true, url: 'wss://fake-slack.local/link' } : { ok: false, error: 'invalid_auth' })
    if (token !== this.botToken) return json({ ok: false, error: 'invalid_auth' })
    if (method === 'auth.test') return json({ ok: true, user_id: this.botId, user: 'nuonuo', team: 'Home' })
    if (method === 'chat.postMessage') {
      if (body.channel === 'CGONE') return json({ ok: false, error: 'channel_not_found' })
      const ts = `1700000000.${String(this.n++).padStart(6, '0')}`; this.sent.push({ ...body, ts } as any); return json({ ok: true, ts })
    }
    if (method === 'chat.update') { this.updates.push(body as any); return json({ ok: true }) }
    return json({ ok: false, error: 'unknown_method' })
  }
}
