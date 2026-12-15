import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { hostname as osHostname, platform as osPlatform } from 'node:os'
import { dirname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {
  AuthorizedController,
  ConnectionMode,
  ForwardedApprovalRequest,
  ForwardedQuestionItem,
  ForwardedQuestionRequest,
  IncomingAuthRequest,
  RemoteDeviceTree,
  RemoteProjectNode,
  RemoteSessionDetail,
  RemoteSessionEventItem,
  RemoteSessionNode,
} from './types.js'

interface PersistedGrant extends AuthorizedController {
  token: string
}

interface PendingAuthRecord extends IncomingAuthRequest {
  callbackUrl?: string
  callbackMode?: ConnectionMode
  issuedToken?: string
  tokenDelivered?: boolean
}

function computeOnlineGrantProof(grantToken: string): string {
  return createHash('sha256').update(`dsh-rc-online:${grantToken}`).digest('hex')
}

function sanitizeCallbackUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  try {
    const u = new URL(trimmed)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined
    return u.origin
  } catch {
    return undefined
  }
}

interface PendingApprovalEntry {
  request: ForwardedApprovalRequest
  resolve: (outcome: 'allowed-once' | 'rejected' | 'cancelled') => void
}

interface PendingQuestionEntry {
  request: ForwardedQuestionRequest
  resolve: (answer: unknown) => void
}

const AUTH_REQUEST_TTL_MS = 5 * 60_000

function friendlyDeviceName(): string {
  const raw = osHostname().replace(/\.local$/i, '')
  return raw || 'DSH Host'
}

function friendlyOsName(): string {
  switch (osPlatform()) {
    case 'darwin':
      return 'macOS'
    case 'win32':
      return 'Windows'
    case 'linux':
      return 'Linux'
    default:
      return osPlatform()
  }
}

function generateVerificationCode(): string {
  const a = String(randomInt(0, 1000)).padStart(3, '0')
  const b = String(randomInt(0, 1000)).padStart(3, '0')
  return `${a}-${b}`
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  if (ba.length === 0 || ba.length !== bb.length) return false
  return timingSafeEqual(ba, bb)
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(body)
}

async function readBodyJson<T extends Record<string, unknown>>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > 2 * 1024 * 1024) {
      throw new Error('request body too large')
    }
    chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {} as T
  const parsed: unknown = JSON.parse(raw)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('request body must be a JSON object')
  }
  return parsed as T
}

function extractSessionTitle(summary: Record<string, unknown>): string {
  const projections = summary.projections as
    | { values?: Record<string, unknown> }
    | undefined
  const values = projections?.values ?? {}
  const candidates = [
    values.sessionTitle,
    values.title,
    values.generatedTitle,
    values.firstUserMessage,
    summary.title,
    summary.displayTitle,
  ]
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim().length > 0) {
      return c.trim().slice(0, 120)
    }
    if (c && typeof c === 'object') {
      const text = (c as { text?: unknown; title?: unknown }).title ?? (c as { text?: unknown }).text
      if (typeof text === 'string' && text.trim().length > 0) {
        return text.trim().slice(0, 120)
      }
    }
  }
  if (summary.blank === true) return '新会话'
  const id = String(summary.sessionId ?? '')
  return id ? `会话 ${id.slice(0, 8)}` : '新会话'
}

function extractSessionIdFromScope(scope: unknown, req: Record<string, unknown>): string {
  const agent = (req.agent ?? scope) as
    | { id?: unknown; session?: { id?: unknown }; sessionId?: unknown }
    | undefined
  if (typeof agent?.session?.id === 'string') return agent.session.id
  if (typeof agent?.id === 'string') return agent.id
  if (typeof agent?.sessionId === 'string') return agent.sessionId
  if (typeof req.sessionId === 'string') return req.sessionId
  return 'unknown'
}

function extractDisplayReason(req: Record<string, unknown>): string | undefined {
  const display = req.displayReason
  if (typeof display === 'string' && display.trim()) return display.trim()
  if (display && typeof display === 'object') {
    const rec = display as Record<string, unknown>
    for (const k of ['zh', 'en', 'text', 'message']) {
      if (typeof rec[k] === 'string' && (rec[k] as string).trim()) {
        return (rec[k] as string).trim()
      }
    }
  }
  if (typeof req.reason === 'string' && req.reason.trim()) return req.reason.trim()
  return undefined
}

/**
 * Runs on the Controlled Host (works in both DSH Desktop and DSH Web).
 * - Exposes `/tailscale-rc/*` on a loopback HTTP port (and proxies all other routes to local DSH WebServer if mounted)
 * - Enforces explicit user approval (with 6-digit verification code) before issuing a remote control grant token
 * - Forwards workspaces, sessions, full event logs, prompts, cancellations, tool approval requests, and user questions
 */
export class RemoteControlHost {
  private readonly ctx: Context
  private readonly grantsFile: string
  private readonly getLocalWebOrigin: () => string | null
  private readonly getNodeHostname: () => string
  private readonly onPeerOnlineBroadcast?: (payload: {
    grantProof?: string
    deviceName?: string
    hostname?: string
    os?: string
  }) => { matched: boolean; deviceId?: string }
  private readonly postViaTsnet?: (targetOrigin: string, path: string, body: unknown) => Promise<void>

  private server: Server | null = null
  private listenedPort: number | null = null
  private readonly pendingAuth = new Map<string, PendingAuthRecord>()
  private readonly grants = new Map<string, PersistedGrant>()
  private readonly pendingApprovals = new Map<string, PendingApprovalEntry>()
  private readonly pendingQuestions = new Map<string, PendingQuestionEntry>()
  private readonly disposers: Array<() => void> = []

  constructor(options: {
    ctx: Context
    grantsFile: string
    getLocalWebOrigin: () => string | null
    getNodeHostname: () => string
    onPeerOnlineBroadcast?: (payload: {
      grantProof?: string
      deviceName?: string
      hostname?: string
      os?: string
    }) => { matched: boolean; deviceId?: string }
    postViaTsnet?: (targetOrigin: string, path: string, body: unknown) => Promise<void>
  }) {
    this.ctx = options.ctx
    this.grantsFile = options.grantsFile
    this.getLocalWebOrigin = options.getLocalWebOrigin
    this.getNodeHostname = options.getNodeHostname
    this.onPeerOnlineBroadcast = options.onPeerOnlineBroadcast
    this.postViaTsnet = options.postViaTsnet
  }

  getOrigin(): string | null {
    return this.listenedPort !== null ? `http://127.0.0.1:${this.listenedPort}` : null
  }

  getDeviceName(): string {
    return friendlyDeviceName()
  }

  getOsName(): string {
    return friendlyOsName()
  }

  async start(): Promise<void> {
    await this.loadGrants()
    this.attachHostHooks()

    if (this.server) return
    const srv = createServer((req, res) => {
      void this.handleHttpRequest(req, res)
    })

    // Forward WebSocket upgrades for non-/tailscale-rc/* paths to local DSH WebServer when active
    srv.on('upgrade', (req, socket, head) => {
      const origin = this.getLocalWebOrigin()
      if (!origin || (req.url ?? '').startsWith('/tailscale-rc/')) {
        socket.destroy()
        return
      }
      const target = new URL(origin)
      const upstream = httpRequest({
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        path: req.url,
        method: req.method,
        headers: { ...req.headers, host: target.host },
      })
      upstream.on('upgrade', (upRes, upSocket, upHead) => {
        const statusLine = `HTTP/${upRes.httpVersion} ${upRes.statusCode ?? 101} ${upRes.statusMessage ?? 'Switching Protocols'}\r\n`
        const rawHeaders = Object.entries(upRes.headers)
          .flatMap(([k, v]) => (Array.isArray(v) ? v.map((item) => `${k}: ${item}`) : v !== undefined ? [`${k}: ${v}`] : []))
          .join('\r\n')
        socket.write(`${statusLine}${rawHeaders}\r\n\r\n`)
        if (upHead.length > 0) socket.write(upHead)
        if (head.length > 0) upSocket.write(head)
        upSocket.pipe(socket)
        socket.pipe(upSocket)
        socket.on('error', () => upSocket.destroy())
        upSocket.on('error', () => socket.destroy())
      })
      upstream.on('error', () => socket.destroy())
      upstream.end()
    })

    await new Promise<void>((resolveListen, rejectListen) => {
      srv.once('error', rejectListen)
      srv.listen(0, '127.0.0.1', () => {
        srv.off('error', rejectListen)
        const addr = srv.address() as AddressInfo | null
        this.listenedPort = addr?.port ?? null
        this.server = srv
        resolveListen()
      })
    })
  }

  async dispose(): Promise<void> {
    for (const d of this.disposers.splice(0)) {
      try {
        d()
      } catch {
        // ignore
      }
    }
    for (const entry of this.pendingApprovals.values()) {
      entry.resolve('cancelled')
    }
    this.pendingApprovals.clear()
    this.pendingQuestions.clear()

    const srv = this.server
    this.server = null
    this.listenedPort = null
    if (srv) {
      await new Promise<void>((resolveClose) => {
        srv.close(() => resolveClose())
        srv.closeAllConnections?.()
      })
    }
  }

  private async loadGrants(): Promise<void> {
    try {
      const raw = await readFile(this.grantsFile, 'utf8')
      const parsed = JSON.parse(raw) as { grants?: PersistedGrant[] }
      if (Array.isArray(parsed.grants)) {
        this.grants.clear()
        for (const g of parsed.grants) {
          if (g && typeof g.id === 'string' && typeof g.token === 'string') {
            this.grants.set(g.id, g)
          }
        }
      }
    } catch {
      this.grants.clear()
    }
  }

  private async persistGrants(): Promise<void> {
    await mkdir(dirname(this.grantsFile), { recursive: true, mode: 0o700 })
    const tmp = `${this.grantsFile}.${randomUUID()}.tmp`
    await writeFile(
      tmp,
      JSON.stringify({ version: 1, grants: [...this.grants.values()] }, null, 2),
      { encoding: 'utf8', mode: 0o600 },
    )
    await rename(tmp, this.grantsFile)
  }

  private pruneExpiredAuth(): void {
    const now = Date.now()
    for (const [id, rec] of this.pendingAuth) {
      if (rec.status === 'pending' && Date.parse(rec.expiresAt) <= now) {
        rec.status = 'expired'
      }
      if (Date.parse(rec.expiresAt) + 10 * 60_000 <= now) {
        this.pendingAuth.delete(id)
      }
    }
  }

  getIncomingRequests(): IncomingAuthRequest[] {
    this.pruneExpiredAuth()
    return [...this.pendingAuth.values()]
      .filter((r) => r.status === 'pending')
      .map(({ issuedToken: _t, tokenDelivered: _d, ...pub }) => pub)
  }

  getAuthorizedControllers(): AuthorizedController[] {
    return [...this.grants.values()].map(({ token: _t, ...pub }) => pub)
  }

  async decideIncomingRequest(requestId: string, approve: boolean): Promise<IncomingAuthRequest> {
    this.pruneExpiredAuth()
    const rec = this.pendingAuth.get(requestId)
    if (!rec) {
      throw new Error(`Authorization request ${requestId} not found`)
    }
    if (rec.status !== 'pending') {
      throw new Error(`Authorization request ${requestId} is already ${rec.status}`)
    }

    if (approve) {
      const token = randomBytes(32).toString('base64url')
      const now = new Date().toISOString()
      // Replace any previous grant for the same clientId
      for (const [gid, existing] of this.grants) {
        if (existing.clientId === rec.clientId) {
          this.grants.delete(gid)
        }
      }
      const grant: PersistedGrant = {
        id: `grant-${randomUUID().slice(0, 8)}`,
        clientId: rec.clientId,
        clientName: rec.clientName,
        clientHost: rec.clientHost,
        clientOs: rec.clientOs,
        ...(rec.callbackUrl ? { callbackUrl: rec.callbackUrl } : {}),
        ...(rec.callbackMode ? { callbackMode: rec.callbackMode } : {}),
        createdAt: now,
        lastSeenAt: now,
        token,
      }
      this.grants.set(grant.id, grant)
      await this.persistGrants()
      rec.status = 'approved'
      rec.issuedToken = token
    } else {
      rec.status = 'rejected'
    }

    const { issuedToken: _t, tokenDelivered: _d, ...pub } = rec
    return pub
  }

  async revokeGrant(grantId: string): Promise<boolean> {
    if (!this.grants.delete(grantId)) return false
    await this.persistGrants()
    return true
  }

  /**
   * Actively notifies previously authorized controllers that this controlled device is now online,
   * allowing them to reconnect immediately without waiting for their next backoff timer.
   * Uses a SHA-256 grant proof (`dsh-rc-online:<token>`) so the raw Bearer token is never transmitted.
   */
  async broadcastOnline(modes?: ConnectionMode[]): Promise<{ attempted: number; delivered: number }> {
    const modeFilter = modes && modes.length > 0 ? new Set(modes) : null
    const targets = [...this.grants.values()].filter((g) => {
      if (!g.callbackUrl) return false
      const mode: ConnectionMode = g.callbackMode === 'tsnet' ? 'tsnet' : 'direct'
      return !modeFilter || modeFilter.has(mode)
    })
    if (targets.length === 0) return { attempted: 0, delivered: 0 }

    let delivered = 0
    await Promise.allSettled(
      targets.map(async (grant) => {
        const payload = {
          grantProof: computeOnlineGrantProof(grant.token),
          deviceName: this.getDeviceName(),
          hostname: this.getNodeHostname(),
          os: this.getOsName(),
        }
        const mode: ConnectionMode = grant.callbackMode === 'tsnet' ? 'tsnet' : 'direct'
        if (mode === 'tsnet') {
          if (!this.postViaTsnet) return
          await this.postViaTsnet(grant.callbackUrl!, '/tailscale-rc/peer/online', payload)
          delivered++
          return
        }
        const endpoint = new URL('/tailscale-rc/peer/online', grant.callbackUrl!).toString()
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(4_000),
        })
        if (res.ok) delivered++
      }),
    )
    return { attempted: targets.length, delivered }
  }

  private authenticateBearer(req: IncomingMessage): PersistedGrant | null {
    const auth = req.headers.authorization ?? ''
    if (!auth.startsWith('Bearer ')) return null
    const candidate = auth.slice('Bearer '.length).trim()
    if (!candidate) return null
    for (const grant of this.grants.values()) {
      if (safeEqual(grant.token, candidate)) {
        grant.lastSeenAt = new Date().toISOString()
        return grant
      }
    }
    return null
  }

  private attachHostHooks(): void {
    const thisHost = this
    const anyCtx = this.ctx as unknown as {
      on?: (
        event: string,
        listener: (...args: unknown[]) => unknown,
        options?: { prepend?: boolean },
      ) => () => void
    }
    if (typeof anyCtx.on !== 'function') return

    // Intercept `approval/request` waterfall: race remote controller decision against local DSH UI
    const offApproval = anyCtx.on(
      'approval/request',
      async function (this: unknown, rawReq: unknown, rawNext: unknown) {
        const next = rawNext as () => Promise<string>
        if (thisHost.grants.size === 0) {
          return next()
        }
        const req = (rawReq ?? {}) as Record<string, unknown>
        const id = `appr-${randomUUID().slice(0, 10)}`
        const sessionId = extractSessionIdFromScope(this, req)
        const forwarded: ForwardedApprovalRequest = {
          id,
          sessionId,
          toolName: typeof req.toolName === 'string' ? req.toolName : 'tool',
          callId: typeof req.callId === 'string' ? req.callId : undefined,
          reason: typeof req.reason === 'string' ? req.reason : undefined,
          displayReason: extractDisplayReason(req),
          createdAt: new Date().toISOString(),
        }

        let settled = false
        let resolveRemote!: (outcome: 'allowed-once' | 'rejected' | 'cancelled') => void
        const remotePromise = new Promise<'allowed-once' | 'rejected' | 'cancelled'>((r) => {
          resolveRemote = (outcome) => {
            if (settled) return
            settled = true
            thisHost.pendingApprovals.delete(id)
            r(outcome)
          }
        })

        thisHost.pendingApprovals.set(id, {
          request: forwarded,
          resolve: resolveRemote,
        })

        const signal = req.signal as AbortSignal | undefined
        const onAbort = () => resolveRemote('cancelled')
        if (signal) {
          if (signal.aborted) {
            thisHost.pendingApprovals.delete(id)
            return 'cancelled'
          }
          signal.addEventListener('abort', onAbort, { once: true })
        }

        // Only let local UI win if it returns a real decision (not 'unavailable')
        const localPromise = new Promise<string>((resolveLocal) => {
          Promise.resolve()
            .then(() => next())
            .then((outcome) => {
              if (typeof outcome === 'string' && outcome !== 'unavailable') {
                resolveLocal(outcome)
              }
            })
            .catch(() => {
              // ignore local unavailability while remote controller can still decide
            })
        })

        try {
          const winner = await Promise.race([remotePromise, localPromise])
          return winner
        } finally {
          settled = true
          thisHost.pendingApprovals.delete(id)
          signal?.removeEventListener('abort', onAbort)
        }
      },
      { prepend: true },
    )
    this.disposers.push(offApproval)

    // Intercept `user-questions/request` waterfall similarly
    const offQuestion = anyCtx.on(
      'user-questions/request',
      async function (this: unknown, rawReq: unknown, rawNext: unknown) {
        const next = rawNext as () => Promise<unknown>
        if (thisHost.grants.size === 0) {
          return next()
        }
        const req = (rawReq ?? {}) as Record<string, unknown>
        const id = `q-${randomUUID().slice(0, 10)}`
        const sessionId = extractSessionIdFromScope(this, req)
        const rawQuestions = Array.isArray(req.questions) ? req.questions : []
        const questions: ForwardedQuestionItem[] = rawQuestions.map((q) => {
          const item = (q ?? {}) as Record<string, unknown>
          return {
            question: String(item.question ?? ''),
            header: typeof item.header === 'string' ? item.header : undefined,
            multiSelect: Boolean(item.multiSelect ?? item.is_multi_select),
            options: Array.isArray(item.options)
              ? item.options.map((opt) =>
                  typeof opt === 'string'
                    ? { label: opt }
                    : {
                        label: String((opt as Record<string, unknown>).label ?? ''),
                        description:
                          typeof (opt as Record<string, unknown>).description === 'string'
                            ? ((opt as Record<string, unknown>).description as string)
                            : undefined,
                      },
                )
              : undefined,
          }
        })

        let settled = false
        let resolveRemote!: (answer: unknown) => void
        const remotePromise = new Promise<unknown>((r) => {
          resolveRemote = (answer) => {
            if (settled) return
            settled = true
            thisHost.pendingQuestions.delete(id)
            r(answer)
          }
        })

        thisHost.pendingQuestions.set(id, {
          request: {
            id,
            sessionId,
            questions,
            createdAt: new Date().toISOString(),
          },
          resolve: resolveRemote,
        })

        const signal = req.signal as AbortSignal | undefined
        const onAbort = () => resolveRemote(undefined)
        if (signal) {
          if (signal.aborted) {
            thisHost.pendingQuestions.delete(id)
            return undefined
          }
          signal.addEventListener('abort', onAbort, { once: true })
        }

        const localPromise = new Promise<unknown>((resolveLocal) => {
          Promise.resolve()
            .then(() => next())
            .then((answer) => {
              if (answer !== undefined) {
                resolveLocal(answer)
              }
            })
            .catch(() => {
              // ignore local unavailability while remote controller can still answer
            })
        })

        try {
          return await Promise.race([remotePromise, localPromise])
        } finally {
          settled = true
          thisHost.pendingQuestions.delete(id)
          signal?.removeEventListener('abort', onAbort)
        }
      },
      { prepend: true },
    )
    this.disposers.push(offQuestion)
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = url.pathname

    if (!pathname.startsWith('/tailscale-rc/')) {
      this.proxyToLocalWebServer(req, res)
      return
    }

    try {
      // 1. Handshake: Request Remote Control Authorization (unauthenticated)
      if (req.method === 'POST' && pathname === '/tailscale-rc/auth/request') {
        const body = await readBodyJson<{
          clientId?: string
          clientName?: string
          clientHost?: string
          clientOs?: string
          callbackUrl?: string
          callbackMode?: string
        }>(req)
        const clientId = String(body.clientId ?? '').trim() || `client-${randomUUID().slice(0, 8)}`
        const clientName = String(body.clientName ?? '').trim() || 'Remote DSH'
        const clientHost = String(body.clientHost ?? '').trim() || 'unknown'
        const clientOs = String(body.clientOs ?? '').trim() || 'unknown'
        const callbackUrl = sanitizeCallbackUrl(body.callbackUrl)
        const callbackMode: ConnectionMode | undefined =
          callbackUrl ? (body.callbackMode === 'tsnet' ? 'tsnet' : 'direct') : undefined

        this.pruneExpiredAuth()
        const now = Date.now()
        const requestId = `req-${randomUUID().slice(0, 10)}`
        const record: PendingAuthRecord = {
          requestId,
          clientId,
          clientName,
          clientHost,
          clientOs,
          ...(callbackUrl ? { callbackUrl, callbackMode } : {}),
          verificationCode: generateVerificationCode(),
          status: 'pending',
          createdAt: new Date(now).toISOString(),
          expiresAt: new Date(now + AUTH_REQUEST_TTL_MS).toISOString(),
        }
        this.pendingAuth.set(requestId, record)
        sendJson(res, 200, {
          ok: true,
          data: {
            requestId: record.requestId,
            verificationCode: record.verificationCode,
            status: record.status,
            deviceName: this.getDeviceName(),
            hostname: this.getNodeHostname(),
            os: this.getOsName(),
            expiresAt: record.expiresAt,
          },
        })
        return
      }

      // 2. Handshake poll: check approval status
      if (req.method === 'GET' && pathname === '/tailscale-rc/auth/status') {
        this.pruneExpiredAuth()
        const requestId = url.searchParams.get('requestId')?.trim() ?? ''
        const rec = this.pendingAuth.get(requestId)
        if (!rec) {
          sendJson(res, 404, { ok: false, error: 'authorization request not found or expired' })
          return
        }
        let grantToken: string | undefined
        if (rec.status === 'approved' && rec.issuedToken && !rec.tokenDelivered) {
          grantToken = rec.issuedToken
          rec.tokenDelivered = true
          rec.issuedToken = undefined
        }
        sendJson(res, 200, {
          ok: true,
          data: {
            requestId: rec.requestId,
            status: rec.status,
            deviceName: this.getDeviceName(),
            hostname: this.getNodeHostname(),
            os: this.getOsName(),
            ...(grantToken ? { grantToken } : {}),
          },
        })
        return
      }

      // 2b. Peer Online Wake-up Broadcast (authenticated via SHA-256 grantProof, not raw Bearer)
      if (req.method === 'POST' && pathname === '/tailscale-rc/peer/online') {
        const body = await readBodyJson<{
          grantProof?: string
          deviceName?: string
          hostname?: string
          os?: string
        }>(req)
        const result = this.onPeerOnlineBroadcast?.(body) ?? { matched: false }
        if (!result.matched) {
          sendJson(res, 401, { ok: false, error: 'unknown grant proof' })
          return
        }
        sendJson(res, 200, { ok: true, data: result })
        return
      }

      // 3. All remaining endpoints require an approved Bearer grant token!
      const grant = this.authenticateBearer(req)
      if (!grant) {
        sendJson(res, 401, {
          ok: false,
          error: 'unauthorized: remote control requires explicit approval from this device',
        })
        return
      }

      // Refresh controller callback URL if supplied in request headers
      const headerCbUrl = sanitizeCallbackUrl(req.headers['x-dsh-callback-url'])
      if (headerCbUrl) {
        const headerCbMode: ConnectionMode =
          req.headers['x-dsh-callback-mode'] === 'tsnet' ? 'tsnet' : 'direct'
        if (grant.callbackUrl !== headerCbUrl || grant.callbackMode !== headerCbMode) {
          grant.callbackUrl = headerCbUrl
          grant.callbackMode = headerCbMode
          void this.persistGrants().catch(() => undefined)
        }
      }

      // 4. GET /tailscale-rc/tree
      if (req.method === 'GET' && pathname === '/tailscale-rc/tree') {
        const tree = await this.buildDeviceTree()
        sendJson(res, 200, { ok: true, data: tree })
        return
      }

      // 5. POST /tailscale-rc/sessions/create
      if (req.method === 'POST' && pathname === '/tailscale-rc/sessions/create') {
        const body = await readBodyJson<{ workspaceId?: string; cwd?: string }>(req)
        const created = await this.createLocalSession(body)
        sendJson(res, 200, { ok: true, data: created })
        return
      }

      // 6. Session routes: /tailscale-rc/sessions/:id/(events|prompt|cancel)
      const sessionMatch = /^\/tailscale-rc\/sessions\/([^/]+)\/(events|prompt|cancel)$/.exec(pathname)
      if (sessionMatch) {
        const sessionId = decodeURIComponent(sessionMatch[1]!)
        const action = sessionMatch[2]!
        if (req.method === 'GET' && action === 'events') {
          const detail = await this.readSessionDetail(sessionId)
          sendJson(res, 200, { ok: true, data: detail })
          return
        }
        if (req.method === 'POST' && action === 'prompt') {
          const body = await readBodyJson<{ text?: string }>(req)
          const text = String(body.text ?? '').trim()
          if (!text) {
            sendJson(res, 400, { ok: false, error: 'prompt text is required' })
            return
          }
          await this.sendPromptToLocalSession(sessionId, text)
          sendJson(res, 200, { ok: true, data: { accepted: true } })
          return
        }
        if (req.method === 'POST' && action === 'cancel') {
          await this.cancelLocalSession(sessionId)
          sendJson(res, 200, { ok: true, data: { cancelled: true } })
          return
        }
      }

      // 7. Approval decision: POST /tailscale-rc/approvals/:id/decide
      const approvalMatch = /^\/tailscale-rc\/approvals\/([^/]+)\/decide$/.exec(pathname)
      if (approvalMatch && req.method === 'POST') {
        const approvalId = decodeURIComponent(approvalMatch[1]!)
        const body = await readBodyJson<{ decision?: string }>(req)
        const decision = body.decision === 'allowed-once' ? 'allowed-once' : 'rejected'
        const entry = this.pendingApprovals.get(approvalId)
        if (!entry) {
          sendJson(res, 404, { ok: false, error: 'approval request already settled or not found' })
          return
        }
        entry.resolve(decision)
        sendJson(res, 200, { ok: true, data: { id: approvalId, decision } })
        return
      }

      // 8. Question answer: POST /tailscale-rc/questions/:id/answer
      const questionMatch = /^\/tailscale-rc\/questions\/([^/]+)\/answer$/.exec(pathname)
      if (questionMatch && req.method === 'POST') {
        const questionId = decodeURIComponent(questionMatch[1]!)
        const body = await readBodyJson<{ answers?: unknown }>(req)
        const entry = this.pendingQuestions.get(questionId)
        if (!entry) {
          sendJson(res, 404, { ok: false, error: 'question request already settled or not found' })
          return
        }
        entry.resolve({ answers: body.answers ?? {} })
        sendJson(res, 200, { ok: true, data: { id: questionId, answered: true } })
        return
      }

      sendJson(res, 404, { ok: false, error: `unknown remote-control route: ${pathname}` })
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  private proxyToLocalWebServer(req: IncomingMessage, res: ServerResponse): void {
    const origin = this.getLocalWebOrigin()
    if (!origin) {
      sendJson(res, 200, {
        ok: true,
        service: 'dsh-tailscale-remote-control',
        deviceName: this.getDeviceName(),
        hostname: this.getNodeHostname(),
        os: this.getOsName(),
      })
      return
    }
    const target = new URL(origin)
    const upstream = httpRequest(
      {
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        path: req.url,
        method: req.method,
        headers: {
          ...req.headers,
          host: target.host,
        },
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers)
        upRes.pipe(res)
      },
    )
    upstream.on('error', (err) => {
      if (!res.headersSent) {
        sendJson(res, 502, { ok: false, error: `local DSH upstream error: ${err.message}` })
      }
    })
    req.pipe(upstream)
  }

  private async buildDeviceTree(): Promise<RemoteDeviceTree> {
    const anyCtx = this.ctx as unknown as {
      get?: (name: string) => unknown
    }
    const workspaceRegistry = anyCtx.get?.('workspaceRegistry') as
      | {
          list?: () => Array<{
            id: string
            title?: string
            path?: string
            sessionIds?: readonly string[]
          }>
          archivedSessionIds?: readonly string[]
        }
      | undefined

    const sessionController = anyCtx.get?.('sessionController') as
      | {
          list?: (req: Record<string, never>, signal: AbortSignal) => Promise<{
            items: Array<Record<string, unknown>>
          }>
        }
      | undefined

    const archived = new Set<string>(
      (workspaceRegistry?.archivedSessionIds ?? []).map(String),
    )

    let rawSessions: Array<Record<string, unknown>> = []
    if (sessionController?.list) {
      try {
        const res = await sessionController.list({}, AbortSignal.timeout(5000))
        if (Array.isArray(res?.items)) {
          rawSessions = res.items
        }
      } catch {
        // Session list may be unavailable in minimal test contexts
      }
    }

    const approvalsBySession = new Map<string, number>()
    for (const entry of this.pendingApprovals.values()) {
      const sid = entry.request.sessionId
      approvalsBySession.set(sid, (approvalsBySession.get(sid) ?? 0) + 1)
    }
    const questionsBySession = new Map<string, number>()
    for (const entry of this.pendingQuestions.values()) {
      const sid = entry.request.sessionId
      questionsBySession.set(sid, (questionsBySession.get(sid) ?? 0) + 1)
    }

    const sessionMap = new Map<string, RemoteSessionNode>()
    for (const item of rawSessions) {
      const sid = String(item.sessionId ?? '')
      if (!sid || archived.has(sid)) continue
      // Skip subagent child sessions in top-level tree
      if (item.parentSessionId) continue
      sessionMap.set(sid, {
        sessionId: sid,
        title: extractSessionTitle(item),
        cwd: typeof item.cwd === 'string' ? item.cwd : undefined,
        updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : 0,
        running: Boolean(item.running),
        blank: Boolean(item.blank),
        pendingApprovals: approvalsBySession.get(sid) ?? 0,
        pendingQuestions: questionsBySession.get(sid) ?? 0,
      })
    }

    const assignedSessionIds = new Set<string>()
    const projects: RemoteProjectNode[] = []
    const workspaces = workspaceRegistry?.list?.() ?? []

    for (const ws of workspaces) {
      const wsId = String(ws.id)
      const wsSessions: RemoteSessionNode[] = []
      for (const sid of ws.sessionIds ?? []) {
        const key = String(sid)
        const node = sessionMap.get(key)
        if (node) {
          assignedSessionIds.add(key)
          wsSessions.push({ ...node, workspaceId: wsId })
        }
      }
      wsSessions.sort((a, b) => b.updatedAt - a.updatedAt)
      const fallbackTitle = ws.path ? ws.path.split(/[\\/]/).filter(Boolean).pop() ?? wsId : wsId
      projects.push({
        workspaceId: wsId,
        title: (ws.title && ws.title.trim()) || fallbackTitle,
        path: ws.path,
        sessions: wsSessions,
      })
    }

    const unassigned: RemoteSessionNode[] = []
    for (const [sid, node] of sessionMap) {
      if (!assignedSessionIds.has(sid)) {
        unassigned.push(node)
      }
    }
    unassigned.sort((a, b) => b.updatedAt - a.updatedAt)
    if (unassigned.length > 0 || projects.length === 0) {
      projects.unshift({
        workspaceId: '__unassigned__',
        title: '无项目',
        isUnassigned: true,
        sessions: unassigned,
      })
    }

    return {
      deviceName: this.getDeviceName(),
      hostname: this.getNodeHostname(),
      os: this.getOsName(),
      updatedAt: new Date().toISOString(),
      projects,
    }
  }

  private async readSessionDetail(sessionId: string): Promise<RemoteSessionDetail> {
    const anyCtx = this.ctx as unknown as {
      get?: (name: string) => unknown
    }
    const sessionController = anyCtx.get?.('sessionController') as
      | {
          events?: (req: Record<string, unknown>, signal: AbortSignal) => Promise<Record<string, unknown>>
          state?: (req: Record<string, unknown>, signal: AbortSignal) => Promise<Record<string, unknown>>
          list?: (req: Record<string, never>, signal: AbortSignal) => Promise<{
            items: Array<Record<string, unknown>>
          }>
        }
      | undefined

    const events: RemoteSessionEventItem[] = []
    let running = false
    let title = `会话 ${sessionId.slice(0, 8)}`
    let cwd: string | undefined

    if (sessionController?.list) {
      try {
        const listRes = await sessionController.list({}, AbortSignal.timeout(4000))
        const match = listRes?.items?.find((item) => String(item.sessionId) === sessionId)
        if (match) {
          title = extractSessionTitle(match)
          running = Boolean(match.running)
          if (typeof match.cwd === 'string') cwd = match.cwd
        }
      } catch {
        // ignore
      }
    }

    if (sessionController?.state) {
      try {
        const st = await sessionController.state({ sessionId }, AbortSignal.timeout(4000))
        if (typeof st?.running === 'boolean') running = st.running
        if (st?.status === 'running') running = true
      } catch {
        // ignore
      }
    }

    if (sessionController?.events) {
      try {
        const page = await sessionController.events(
          { sessionId, maxMessages: 200 },
          AbortSignal.timeout(5000),
        )
        const rawList = Array.isArray(page?.events)
          ? page.events
          : Array.isArray(page?.items)
            ? page.items
            : []
        rawList.forEach((ev, idx) => {
          const rec = (ev ?? {}) as Record<string, unknown>
          events.push({
            seq: typeof rec.seq === 'number' ? rec.seq : idx,
            type: typeof rec.type === 'string' ? rec.type : 'unknown',
            time: typeof rec.time === 'number' ? rec.time : undefined,
            data: rec.data ?? rec,
          })
        })
      } catch {
        // ignore
      }
    }

    const pendingApprovals = [...this.pendingApprovals.values()]
      .filter((e) => e.request.sessionId === sessionId)
      .map((e) => e.request)
    const pendingQuestions = [...this.pendingQuestions.values()]
      .filter((e) => e.request.sessionId === sessionId)
      .map((e) => e.request)

    return {
      sessionId,
      title,
      cwd,
      running,
      events,
      pendingApprovals,
      pendingQuestions,
    }
  }

  private async createLocalSession(params: {
    workspaceId?: string
    cwd?: string
  }): Promise<{ sessionId: string; workspaceId?: string }> {
    const anyCtx = this.ctx as unknown as {
      get?: (name: string) => unknown
    }
    const sessionController = anyCtx.get?.('sessionController') as
      | {
          create?: (req: Record<string, unknown>) => Promise<{ sessionId?: string }>
        }
      | undefined
    if (!sessionController?.create) {
      throw new Error('sessionController service is not available on this host')
    }

    let cwd = params.cwd
    const workspaceId =
      params.workspaceId && params.workspaceId !== '__unassigned__'
        ? params.workspaceId
        : undefined
    if (!cwd && workspaceId) {
      const workspaceRegistry = anyCtx.get?.('workspaceRegistry') as
        | { get?: (id: string) => { path?: string } | undefined }
        | undefined
      cwd = workspaceRegistry?.get?.(workspaceId)?.path
    }

    const created = await sessionController.create({
      ...(workspaceId ? { workspaceId } : {}),
      ...(cwd ? { cwd } : {}),
    })
    if (!created?.sessionId) {
      throw new Error('failed to create remote session')
    }
    return { sessionId: String(created.sessionId), workspaceId }
  }

  private async sendPromptToLocalSession(sessionId: string, text: string): Promise<void> {
    const anyCtx = this.ctx as unknown as {
      get?: (name: string) => unknown
    }
    const sessionController = anyCtx.get?.('sessionController') as
      | {
          prompt?: (req: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>
        }
      | undefined
    if (!sessionController?.prompt) {
      throw new Error('sessionController service is not available on this host')
    }
    await sessionController.prompt(
      {
        sessionId,
        requestId: randomUUID(),
        content: [{ type: 'text', text }],
      },
      AbortSignal.timeout(15_000),
    )
  }

  private async cancelLocalSession(sessionId: string): Promise<void> {
    const anyCtx = this.ctx as unknown as {
      get?: (name: string) => unknown
    }
    const sessionController = anyCtx.get?.('sessionController') as
      | {
          cancel?: (req: Record<string, unknown>) => unknown
        }
      | undefined
    if (!sessionController?.cancel) {
      throw new Error('sessionController service is not available on this host')
    }
    await sessionController.cancel({ sessionId })
  }
}
