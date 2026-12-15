import type { PairingStore } from './pairing-store.js'
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createServer as createTlsServer, type Server as TlsServer } from 'node:https'
import { BlockList, isIP } from 'node:net'
import {
  endpoint,
  isValidPairingCode,
  normalizePairingCode,
  requestLifetime,
  requestLimit,
  responseLimit,
  verifyCall,
} from './rc-protocol.js'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { hostname as osHostname, platform as osPlatform } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import type {
  AuthorizedController,
  DeviceIconId,
  ForwardedApprovalRequest,
  ForwardedQuestionItem,
  ForwardedQuestionRequest,
  IncomingAuthRequest,
  RemoteDeviceTree,
  RemoteModelOption,
  RemotePermissionOption,
  RemoteProjectNode,
  RemoteSessionControls,
  RemoteSessionDetail,
  RemoteSessionEventItem,
  RemoteSessionNode,
} from './types.js'

interface PendingAuthRecord extends IncomingAuthRequest {
  publicKey: string
  grantId?: string
}

interface Grant extends AuthorizedController {
  requestId: string
  publicKey: string
}

// Never bind the direct listener to a wildcard or a public interface.
const directNetworks = new BlockList()
directNetworks.addSubnet('127.0.0.0', 8)
directNetworks.addSubnet('10.0.0.0', 8)
directNetworks.addSubnet('100.64.0.0', 10)
directNetworks.addSubnet('172.16.0.0', 12)
directNetworks.addSubnet('192.168.0.0', 16)
directNetworks.addAddress('::1', 'ipv6')
directNetworks.addSubnet('fc00::', 7, 'ipv6')

export interface DirectListener {
  origin: string
  certFile?: string
  keyFile?: string
  certPem?: string
  keyPem?: string
  fingerprint256?: string
}

interface PendingApprovalEntry {
  request: ForwardedApprovalRequest
  resolve: (outcome: 'allowed-once' | 'rejected' | 'cancelled') => void
}

interface PendingQuestionEntry {
  request: ForwardedQuestionRequest
  resolve: (answer: unknown) => void
}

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

const UI_SESSION_EVENT_TYPES = new Set([
  'user/message',
  'assistant/message',
  'tool/call',
  'tool/result',
  'approval/asked',
  'approval/decided',
  'turn/end',
  'command/run',
  'command/done',
])

const MAX_EVENT_STRING_CHARS = 16_000
const MAX_SESSION_EVENTS_JSON_BYTES = 2 * 1024 * 1024

function truncateEventValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    if (value.length <= MAX_EVENT_STRING_CHARS) return value
    return `${value.slice(0, MAX_EVENT_STRING_CHARS)}\n…（已截断，共 ${value.length} 字符）`
  }
  if (!value || typeof value !== 'object') return value
  if (depth >= 8) return '[nested]'
  if (Array.isArray(value)) {
    return value.slice(0, 200).map((item) => truncateEventValue(item, depth + 1))
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if ((k === 'dataUrl' || k === 'base64' || k === 'bytes') && typeof v === 'string' && v.length > 2048) {
      out[k] = `[binary ${v.length} chars]`
    } else {
      out[k] = truncateEventValue(v, depth + 1)
    }
  }
  return out
}

function shouldIncludeSessionEvent(ev: Record<string, unknown>): boolean {
  const type = typeof ev.type === 'string' ? ev.type : ''
  if (!type) return false
  // Skip replacement surface events (e.g. compaction checkpoints)
  if (typeof ev.surfaceOp === 'string' && ev.surfaceOp !== 'append') return false
  if (type === 'user/message') {
    const data = ev.data as Record<string, unknown> | undefined
    const source = data?.source as Record<string, unknown> | undefined
    if (source?.kind === 'compact-checkpoint') return false
    return true
  }
  if (type === 'turn/end') {
    const data = ev.data as Record<string, unknown> | undefined
    return Boolean(data?.error || data?.failure)
  }
  return UI_SESSION_EVENT_TYPES.has(type) || type.includes('error')
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  if (Buffer.byteLength(body) > responseLimit)
    return sendJson(res, 413, { ok: false, error: 'response too large' })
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
    if (total > requestLimit) {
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
  const projections = summary.projections as { values?: Record<string, unknown> } | undefined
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

// The bridge key is exchanged only over sidecar stdio. A local socket alone conveys no authority.
export class RemoteControlHost {
  private readonly ctx: Context
  private readonly getNodeHostname: () => string
  private readonly getCustomDeviceName?: () => string | undefined
  private readonly getCustomDeviceIcon?: () => DeviceIconId | undefined
  private readonly scratchRootDir?: string
  private bridgeKey = ''
  private pairingCode = ''
  private direct: TlsServer | null = null
  private directCode = ''
  private directOriginValue: string | undefined
  private directFingerprintValue: string | undefined
  private readonly replay = new Map<string, number>()
  private readonly limits = new Map<string, { count: number; until: number }>()
  private active = 0
  private sweep?: NodeJS.Timeout
  private server: Server | null = null
  private listenedPort: number | null = null
  private readonly pendingAuth = new Map<string, PendingAuthRecord>()
  private readonly grants = new Map<string, Grant>()
  private readonly pendingApprovals = new Map<string, PendingApprovalEntry>()
  private readonly pendingQuestions = new Map<string, PendingQuestionEntry>()
  private readonly disposers: Array<() => void> = []

  private readonly store?: PairingStore
  private epoch = ''
  constructor(options: {
    store?: PairingStore
    ctx: Context
    getNodeHostname: () => string
    getCustomDeviceName?: () => string | undefined
    getCustomDeviceIcon?: () => DeviceIconId | undefined
    scratchRootDir?: string
  }) {
    this.store = options.store
    this.ctx = options.ctx
    this.getNodeHostname = options.getNodeHostname
    this.getCustomDeviceName = options.getCustomDeviceName
    this.getCustomDeviceIcon = options.getCustomDeviceIcon
    this.scratchRootDir = options.scratchRootDir
  }

  enableBridge(code = ''): string {
    this.disableBridge()
    this.pairingCode = code
    this.bridgeKey = randomBytes(32).toString('base64url')
    return this.bridgeKey
  }

  disableBridge(): void {
    this.bridgeKey = ''
    this.pairingCode = ''
    this.clearPending('tsnet:')
    this.server?.closeAllConnections()
  }

  private clearPending(prefix: string): void {
    for (const [id, r] of this.pendingAuth) if (r.peerId.startsWith(prefix)) this.pendingAuth.delete(id)
    this.releaseIfIdle()
  }

  private hasActiveGrants() {
    return [...this.grants.values()].some((g) =>
      g.peerId.startsWith('direct:') ? this.directActive : !!this.bridgeKey,
    )
  }

  private releaseIfIdle(): void {
    if (this.hasActiveGrants()) return
    for (const e of this.pendingApprovals.values()) e.resolve('cancelled')
    for (const e of this.pendingQuestions.values()) e.resolve(undefined)
  }

  get directActive() {
    return Boolean(this.direct?.listening)
  }

  getDirectOrigin(): string | undefined {
    return this.direct?.listening ? this.directOriginValue : undefined
  }

  getDirectPairingCode(): string | undefined {
    return this.direct?.listening && this.directCode ? this.directCode : undefined
  }

  getDirectCertFingerprint(): string | undefined {
    return this.direct?.listening ? this.directFingerprintValue : undefined
  }

  async startDirect(config: DirectListener, rawCode: string): Promise<{ origin: string; port: number }> {
    const code = rawCode.trim()
    const u = new URL(config.origin)
    const ip = u.hostname.replace(/^\[|\]$/g, '')
    const requestedPort = u.port ? Number(u.port) : 0
    if (
      u.protocol !== 'https:' ||
      !isIP(ip) ||
      !directNetworks.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4') ||
      !Number.isInteger(requestedPort) ||
      requestedPort < 0 ||
      requestedPort > 65535 ||
      !isValidPairingCode(code) ||
      this.direct
    )
      throw new Error(
        'Direct mode requires a private LAN HTTPS IP and an 8-digit (or 8–128 character) pairing code',
      )

    const key = config.keyPem ?? (config.keyFile ? await readFile(config.keyFile) : undefined)
    const cert = config.certPem ?? (config.certFile ? await readFile(config.certFile) : undefined)
    if (!key || !cert) {
      throw new Error('TLS certificate and private key are required for direct mode')
    }

    let boundHost = ''
    const srv = createTlsServer(
      {
        key,
        cert,
        minVersion: 'TLSv1.2',
      },
      (req, res) => {
        if (!boundHost || req.headers.host !== boundHost || this.direct !== srv) {
          res.writeHead(403).end()
          return
        }
        this.accept(req, res, 'direct:' + req.socket.remoteAddress)
      },
    )
    this.harden(srv)
    const listenOnPort = (port: number) =>
      new Promise<number>((ok, fail) => {
        srv.once('error', fail)
        srv.listen(port, ip, () => {
          srv.off('error', fail)
          const addr = srv.address() as AddressInfo | null
          ok(addr?.port ?? port)
        })
      })

    let actualPort: number
    try {
      actualPort = await listenOnPort(requestedPort)
    } catch (err) {
      // If a previously saved ephemeral port is busy on restart, fall back to a fresh free port
      if (requestedPort !== 0 && !config.certFile && (err as NodeJS.ErrnoException).code === 'EADDRINUSE') {
        actualPort = await listenOnPort(0)
      } else {
        throw err
      }
    }

    const formattedIp = isIP(ip) === 6 ? `[${ip}]` : ip
    boundHost = `${formattedIp}:${actualPort}`
    const actualOrigin = `https://${boundHost}`

    this.directCode = code
    this.directOriginValue = actualOrigin
    this.directFingerprintValue = config.fingerprint256
    this.direct = srv
    return { origin: actualOrigin, port: actualPort }
  }

  async stopDirect(): Promise<void> {
    const srv = this.direct
    this.direct = null
    this.directCode = ''
    this.directOriginValue = undefined
    this.directFingerprintValue = undefined
    this.clearPending('direct:')
    if (srv)
      await new Promise<void>((done) => {
        srv.close(() => done())
        srv.closeAllConnections()
      })
  }

  getOrigin(): string | null {
    return this.listenedPort !== null ? `http://127.0.0.1:${this.listenedPort}` : null
  }

  getDeviceName(): string {
    const custom = this.getCustomDeviceName?.()?.trim()
    return custom || friendlyDeviceName()
  }

  getDeviceIcon(): DeviceIconId {
    return this.getCustomDeviceIcon?.() || 'auto'
  }

  getOsName(): string {
    return friendlyOsName()
  }

  private harden(srv: Server): void {
    srv.maxConnections = 64
    srv.headersTimeout = 5000
    srv.requestTimeout = 10000
    srv.setTimeout(25_000)
    srv.on('upgrade', (_req, socket) => socket.destroy())
    srv.on('connect', (_req, socket) => socket.destroy())
  }

  async start(): Promise<void> {
    if (this.server) return
    this.epoch = randomBytes(32).toString('base64url')
    for (const grant of this.store?.get<Grant[]>('controllers') ?? []) this.grants.set(grant.id, grant)
    this.attachHostHooks()
    this.sweep = setInterval(() => this.prune(), 15_000)
    this.sweep.unref()
    const srv = createServer((req, res) => {
      const peer = req.headers['x-dsh-peer']
      if (
        req.headers.host !== '127.0.0.1:' + this.listenedPort ||
        typeof peer !== 'string' ||
        !/^[\w-]{1,100}$/.test(peer) ||
        !safeEqual(this.bridgeKey, String(req.headers['x-dsh-bridge'] ?? ''))
      ) {
        sendJson(res, 401, { ok: false, error: 'private listener' })
        return
      }
      this.accept(req, res, 'tsnet:' + peer)
    })
    this.harden(srv)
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
    clearInterval(this.sweep)
    this.disableBridge()
    await this.stopDirect()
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

  private prune(): void {
    const now = Date.now()
    for (const [id, r] of this.pendingAuth) if (Date.parse(r.expiresAt) <= now) this.pendingAuth.delete(id)
    for (const [id, b] of this.limits) if (b.until <= now) this.limits.delete(id)
    this.releaseIfIdle()
  }

  getIncomingRequests(): IncomingAuthRequest[] {
    this.prune()
    return [...this.pendingAuth.values()]
      .filter((r) => r.status === 'pending')
      .map(({ publicKey, grantId, ...r }) => r)
  }

  getAuthorizedControllers(): AuthorizedController[] {
    this.prune()
    return [...this.grants.values()].map(({ publicKey, requestId, ...g }) => g)
  }

  async decideIncomingRequest(id: string, approve: boolean): Promise<IncomingAuthRequest> {
    this.prune()
    const r = this.pendingAuth.get(id)
    if (!r || r.status !== 'pending') throw new Error('Unknown or expired request')
    if (approve) {
      if (this.grants.size >= 32) throw new Error('Too many paired devices')
      const now = new Date().toISOString()
      const grantId = randomBytes(32).toString('base64url')
      const grant: Grant = {
        requestId: r.requestId,
        id: grantId,
        publicKey: r.publicKey,
        peerId: r.peerId,
        clientId: r.clientId,
        clientName: r.clientName,
        clientHost: r.clientHost,
        clientOs: r.clientOs,
        createdAt: now,
        lastSeenAt: now,
      }
      this.store?.save('controllers', [...this.grants.values(), grant])
      this.grants.set(grantId, grant)
      r.grantId = grantId
    }
    r.status = approve ? 'approved' : 'rejected'
    this.ctx.logger?.info?.('DSH pairing %s for %s (%s)', r.status, r.peerId, r.clientId.slice(0, 12))
    const { publicKey, grantId, ...result } = r
    return result
  }

  async revokeGrant(id: string): Promise<boolean> {
    if (!this.grants.has(id)) return false
    this.store?.save(
      'controllers',
      [...this.grants.values()].filter((g) => g.id !== id),
    )
    for (const [rid, r] of this.pendingAuth) if (r.grantId === id) this.pendingAuth.delete(rid)
    const g = this.grants.get(id)
    const removed = this.grants.delete(id)
    if (g) this.ctx.logger?.info?.('DSH pairing revoked for %s (%s)', g.peerId, g.clientId.slice(0, 12))
    this.releaseIfIdle()
    return removed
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
        if (!thisHost.hasActiveGrants()) {
          return next()
        }
        const req = (rawReq ?? {}) as Record<string, unknown>
        const id = `appr-${randomUUID()}`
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

        const timeout = setTimeout(() => resolveRemote('cancelled'), 5 * 60_000)
        try {
          const winner = await Promise.race([remotePromise, localPromise])
          return winner
        } finally {
          clearTimeout(timeout)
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
        if (!thisHost.hasActiveGrants()) {
          return next()
        }
        const req = (rawReq ?? {}) as Record<string, unknown>
        const id = `q-${randomUUID()}`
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

        const timeout = setTimeout(() => resolveRemote(undefined), 5 * 60_000)
        try {
          return await Promise.race([remotePromise, localPromise])
        } finally {
          clearTimeout(timeout)
          settled = true
          thisHost.pendingQuestions.delete(id)
          signal?.removeEventListener('abort', onAbort)
        }
      },
      { prepend: true },
    )
    this.disposers.push(offQuestion)
  }

  private allow(key: string, max: number): boolean {
    let b = this.limits.get(key)
    if (!b || b.until <= Date.now()) {
      if (this.limits.size >= 512) return false
      this.limits.set(key, (b = { count: 0, until: Date.now() + 60_000 }))
    }
    return ++b.count <= max
  }

  private accept(req: IncomingMessage, res: ServerResponse, peer: string): void {
    if (
      req.url !== endpoint ||
      req.method !== 'POST' ||
      req.headers.origin !== undefined ||
      req.headers['sec-fetch-site'] !== undefined ||
      req.headers['content-type'] !== 'application/json'
    ) {
      sendJson(res, 403, { ok: false, error: 'unsupported request' })
      return
    }
    if (this.active >= 32 || !this.allow(peer, 240)) {
      sendJson(res, 429, { ok: false, error: 'rate limited' })
      return
    }
    this.active++
    void this.handleHttpRequest(req, res, peer)
      .catch(() => {
        if (!res.headersSent && !res.destroyed)
          sendJson(res, 400, { ok: false, error: 'invalid request or operation failed' })
      })
      .finally(() => {
        this.active--
      })
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse, peer: string): Promise<void> {
    const deny = (status = 401) =>
      sendJson(res, status, { ok: false, error: 'authorization required or expired' })
    const response = (data: unknown) => sendJson(res, 200, { ok: true, data })
    const direct = peer.startsWith('direct:')
    const listener = direct ? this.direct : this.bridgeKey
    const envelope = await readBodyJson(req)
    if (!listener || listener !== (direct ? this.direct : this.bridgeKey) || res.destroyed) return deny()
    const call = verifyCall(envelope, this.replay)
    if (!call) return deny()
    const { args, publicKey } = call
    const action = args.action
    this.prune()
    if (action === 'pair') {
      const code = direct ? this.directCode : this.pairingCode
      if (!this.allow('pair:' + peer, 5) || this.pendingAuth.size >= 32) return deny(429)
      if (code && !safeEqual(normalizePairingCode(code), normalizePairingCode(args.code))) return deny()
      const label = (value: unknown) =>
        typeof value === 'string'
          ? value
              .replace(/[\p{Cc}\p{Cf}]/gu, '')
              .trim()
              .slice(0, 80)
          : ''
      const requestId = randomBytes(32).toString('base64url')
      const verificationCode = generateVerificationCode()
      const expiresAt = new Date(Date.now() + requestLifetime).toISOString()
      this.pendingAuth.set(requestId, {
        requestId,
        verificationCode,
        expiresAt,
        peerId: peer,
        publicKey,
        clientId: createHash('sha256').update(publicKey).digest('hex'),
        clientName: label(args.clientName) || 'DSH',
        clientHost: label(args.clientHost),
        clientOs: label(args.clientOs),
        createdAt: new Date().toISOString(),
        status: 'pending',
      })
      return response({ requestId, verificationCode, expiresAt })
    }
    // A LAN address can change via DHCP. The signing key stays bound to the
    // same transport, and tsnet additionally requires the exact stable node ID.
    const matches = (g: Grant) =>
      g.publicKey === publicKey && (direct ? g.peerId.startsWith('direct:') : g.peerId === peer)
    if (action === 'poll' || action === 'withdraw') {
      // Approval may have been committed just before either plugin restarted.
      const grant = [...this.grants.values()].find((g) => g.requestId === args.requestId && matches(g))
      if (grant) {
        if (action === 'withdraw') {
          await this.revokeGrant(grant.id)
          return response({ withdrawn: true })
        }
        return response({ status: 'approved', grantId: grant.id, epoch: this.epoch })
      }
      const r = this.pendingAuth.get(String(args.requestId))
      if (!r) return sendJson(res, 401, { ok: false, code: 'expired' })
      if (r.publicKey !== publicKey || r.peerId !== peer || r.grantId) return deny()
      if (action === 'withdraw') {
        this.pendingAuth.delete(r.requestId)
        return response({ withdrawn: true })
      }
      return response({ status: r.status })
    }
    const g = this.grants.get(String(args.grantId))
    if (!g) return sendJson(res, 401, { ok: false, code: 'revoked' })
    if (!matches(g)) return deny()
    // A restarted host has an empty nonce cache. Require a freshly signed
    // request for this boot before dispatching any privileged operation.
    if (args.epoch !== this.epoch) return sendJson(res, 409, { ok: false, epoch: this.epoch })
    if (direct) g.peerId = peer
    g.lastSeenAt = new Date().toISOString()
    const finish = (data: unknown) => (this.grants.get(g.id) === g ? response(data) : deny())
    const sid = typeof args.sessionId === 'string' ? args.sessionId : ''
    switch (action) {
      case 'tree':
        return finish(await this.buildDeviceTree())
      case 'create':
        return finish(
          await this.createLocalSession({
            workspaceId: typeof args.workspaceId === 'string' ? args.workspaceId : undefined,
            cwd: typeof args.cwd === 'string' ? args.cwd : undefined,
          }),
        )
      case 'events':
        if (sid) return finish(await this.readSessionDetail(sid))
        break
      case 'prompt':
        if (!sid || typeof args.text !== 'string' || !args.text.trim()) break
        await this.sendPromptToLocalSession(sid, args.text)
        return finish({ accepted: true })
      case 'cancel':
        if (!sid) break
        await this.cancelLocalSession(sid)
        return finish({ cancelled: true })
      case 'setPermission':
        if (!sid || typeof args.preset !== 'string' || !args.preset.trim()) break
        await this.setLocalSessionPermission(sid, args.preset.trim())
        return finish({ updated: true })
      case 'selectModel':
        if (!sid || typeof args.provider !== 'string' || typeof args.model !== 'string') break
        await this.selectLocalSessionModel(
          sid,
          args.provider.trim(),
          args.model.trim(),
          typeof args.reasoningEffort === 'string' && args.reasoningEffort.trim()
            ? args.reasoningEffort.trim()
            : undefined,
        )
        return finish({ updated: true })
      case 'approval': {
        const entry = this.pendingApprovals.get(String(args.approvalId))
        if (!entry || (args.decision !== 'allowed-once' && args.decision !== 'rejected')) break
        this.ctx.logger?.info?.(
          'Remote approval %s from %s (%s)',
          args.decision,
          g.peerId,
          g.clientId.slice(0, 12),
        )
        entry.resolve(args.decision)
        return finish({ decided: true })
      }
      case 'answer': {
        const entry = this.pendingQuestions.get(String(args.questionId))
        if (!entry || !args.answers || typeof args.answers !== 'object') break
        entry.resolve({ answers: args.answers })
        return finish({ answered: true })
      }
      case 'unpair':
        await this.revokeGrant(g.id)
        return response({ disconnected: true })
    }
    return deny(400)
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
          list?: (
            req: Record<string, never>,
            signal: AbortSignal,
          ) => Promise<{
            items: Array<Record<string, unknown>>
          }>
        }
      | undefined

    const archived = new Set<string>((workspaceRegistry?.archivedSessionIds ?? []).map(String))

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
      const fallbackTitle = ws.path ? (ws.path.split(/[\\/]/).filter(Boolean).pop() ?? wsId) : wsId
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
    // Always expose "无项目" at the top of the device tree so local & remote devices match
    projects.unshift({
      workspaceId: '__unassigned__',
      title: '无项目',
      path: this.scratchRootDir,
      isUnassigned: true,
      sessions: unassigned,
    })

    return {
      deviceName: this.getDeviceName(),
      deviceIcon: this.getDeviceIcon(),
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
          page?: (req: Record<string, unknown>, signal: AbortSignal) => Promise<Record<string, unknown>>
          state?: (req: Record<string, unknown>, signal: AbortSignal) => Promise<Record<string, unknown>>
          list?: (
            req: Record<string, never>,
            signal: AbortSignal,
          ) => Promise<{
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

    const eventsFn = sessionController?.events ?? sessionController?.page
    if (eventsFn) {
      try {
        // Real DSH HistoryController.events requires `{ address: { kind: 'session', sessionId } }`
        // and returns `{ cursor, hasMore, records: [{ type: 'event', event }] }`.
        const page = await eventsFn.call(
          sessionController,
          { address: { kind: 'session', sessionId }, maxMessages: 200 },
          AbortSignal.timeout(8000),
        )
        const rawList = Array.isArray(page?.records)
          ? page.records
          : Array.isArray(page?.events)
            ? page.events
            : Array.isArray(page?.items)
              ? page.items
              : []
        for (let idx = 0; idx < rawList.length; idx++) {
          const entry = (rawList[idx] ?? {}) as Record<string, unknown>
          const rec =
            entry.type === 'event' && entry.event && typeof entry.event === 'object'
              ? (entry.event as Record<string, unknown>)
              : entry
          if (!shouldIncludeSessionEvent(rec)) continue
          events.push({
            seq: typeof rec.seq === 'number' ? rec.seq : idx,
            type: String(rec.type),
            time: typeof rec.time === 'number' ? rec.time : undefined,
            data: truncateEventValue(rec.data ?? rec),
          })
        }
        // Keep newest events within safe JSON payload budget so large historical sessions never hit 413
        while (events.length > 1 && Buffer.byteLength(JSON.stringify(events)) > MAX_SESSION_EVENTS_JSON_BYTES) {
          events.splice(0, Math.max(1, Math.floor(events.length / 4)))
        }
      } catch (err) {
        this.ctx.logger?.warn?.(
          'Failed to read session events for %s: %s',
          sessionId,
          err instanceof Error ? err.message : String(err),
        )
      }
    }

    const pendingApprovals = [...this.pendingApprovals.values()]
      .filter((e) => e.request.sessionId === sessionId)
      .map((e) => e.request)
    const pendingQuestions = [...this.pendingQuestions.values()]
      .filter((e) => e.request.sessionId === sessionId)
      .map((e) => e.request)
    const controls = await this.readSessionControls(sessionId)

    return {
      sessionId,
      title,
      cwd,
      running,
      events,
      pendingApprovals,
      pendingQuestions,
      ...(controls ? { controls } : {}),
    }
  }

  private async readSessionControls(sessionId: string): Promise<RemoteSessionControls | undefined> {
    const anyCtx = this.ctx as unknown as { get?: (name: string) => unknown }
    const controls: RemoteSessionControls = {}

    const sessionController = anyCtx.get?.('sessionController') as
      | {
          projections?: (
            req: { sessionId: string },
            signal: AbortSignal,
          ) => Promise<{
            baseline?: { values?: Record<string, unknown> }
            hints?: { values?: Record<string, unknown> }
            values?: Record<string, unknown>
          } | null>
        }
      | undefined

    if (sessionController?.projections) {
      try {
        const res = await sessionController.projections({ sessionId }, AbortSignal.timeout(3000))
        const values = res?.baseline?.values ?? res?.hints?.values ?? res?.values ?? {}
        const perms = values.permissions as { preset?: unknown; value?: unknown } | string | undefined
        if (typeof perms === 'string' && perms) {
          controls.permissionPreset = perms
        } else if (perms && typeof perms === 'object') {
          const p = perms.preset ?? perms.value
          if (typeof p === 'string' && p) controls.permissionPreset = p
        }
        const plan = values.plan as { active?: unknown; pending?: unknown } | undefined
        if (plan && typeof plan === 'object') {
          const active = Boolean(plan.active)
          controls.planActive = Boolean(plan.pending) ? !active : active
        }
        const ms = values.modelSelection as
          | { provider?: unknown; model?: unknown; reasoningEffort?: unknown }
          | undefined
        if (ms && typeof ms.provider === 'string' && typeof ms.model === 'string') {
          controls.model = {
            provider: ms.provider,
            model: ms.model,
            ...(typeof ms.reasoningEffort === 'string' ? { reasoningEffort: ms.reasoningEffort } : {}),
          }
        }
      } catch {
        // projections may be absent in minimal test hosts
      }
    }

    const permissionPresets = anyCtx.get?.('permissionPresets') as
      | {
          catalog?: () => {
            options?: Array<{ value?: unknown; name?: unknown; description?: unknown }>
            defaultPreset?: unknown
          }
        }
      | undefined
    if (permissionPresets?.catalog) {
      try {
        const cat = permissionPresets.catalog()
        if (Array.isArray(cat?.options) && cat.options.length > 0) {
          const opts: RemotePermissionOption[] = []
          for (const opt of cat.options) {
            if (typeof opt?.value === 'string' && opt.value) {
              opts.push({
                value: opt.value,
                name: typeof opt.name === 'string' && opt.name ? opt.name : opt.value,
                ...(typeof opt.description === 'string' ? { description: opt.description } : {}),
              })
            }
          }
          if (opts.length > 0) controls.permissionOptions = opts
        }
        if (!controls.permissionPreset && typeof cat?.defaultPreset === 'string') {
          controls.permissionPreset = cat.defaultPreset
        }
      } catch {
        // ignore
      }
    }

    const llm = anyCtx.get?.('llm') as
      | {
          listProviders?: () => Array<{ id: string; name?: string }>
          listModels?: (providerId: string) => Promise<Array<{ id: string; name?: string }>>
          resolveModelInfo?: (
            providerId: string,
            modelId: string,
          ) => Promise<{ reasoning?: { efforts?: Array<{ id: string; name: string }> } }>
        }
      | undefined
    if (llm?.listProviders && llm?.listModels) {
      try {
        const providers = llm.listProviders()
        const modelOptions: RemoteModelOption[] = []
        for (const prov of providers) {
          try {
            const models = await llm.listModels(prov.id)
            for (const m of models) {
              let reasoningEfforts: Array<{ id: string; name: string }> | undefined
              if (llm.resolveModelInfo) {
                try {
                  const info = await llm.resolveModelInfo(prov.id, m.id)
                  if (Array.isArray(info?.reasoning?.efforts) && info.reasoning.efforts.length > 0) {
                    reasoningEfforts = info.reasoning.efforts.map((e) => ({ id: e.id, name: e.name }))
                  }
                } catch {
                  // ignore per-model info failure
                }
              }
              modelOptions.push({
                provider: prov.id,
                providerName: prov.name || prov.id,
                id: m.id,
                name: m.name || m.id,
                ...(reasoningEfforts ? { reasoningEfforts } : {}),
              })
            }
          } catch {
            // ignore provider failure
          }
        }
        if (modelOptions.length > 0) controls.modelOptions = modelOptions
      } catch {
        // ignore
      }
    }

    if (!controls.model) {
      const defaultModel = anyCtx.get?.('agentDefaultModel') as
        | { currentSelection?: () => { provider?: string; model?: string; reasoningEffort?: string } | undefined }
        | undefined
      try {
        const sel = defaultModel?.currentSelection?.()
        if (sel?.provider && sel?.model) {
          controls.model = {
            provider: sel.provider,
            model: sel.model,
            ...(sel.reasoningEffort ? { reasoningEffort: sel.reasoningEffort } : {}),
          }
        }
      } catch {
        // ignore
      }
    }

    return Object.keys(controls).length > 0 ? controls : undefined
  }

  private async setLocalSessionPermission(sessionId: string, preset: string): Promise<void> {
    const anyCtx = this.ctx as unknown as { get?: (name: string) => unknown }
    const permissionPresets = anyCtx.get?.('permissionPresets') as
      | { set?: (req: { sessionId: string; preset: string }) => Promise<unknown> }
      | undefined
    if (permissionPresets?.set) {
      await permissionPresets.set({ sessionId, preset })
      return
    }
    await this.sendPromptToLocalSession(sessionId, `/permission ${preset}`)
  }

  private async selectLocalSessionModel(
    sessionId: string,
    provider: string,
    model: string,
    reasoningEffort?: string,
  ): Promise<void> {
    const anyCtx = this.ctx as unknown as { get?: (name: string) => unknown }
    const sessionController = anyCtx.get?.('sessionController') as
      | {
          selectModel?: (req: {
            sessionId: string
            provider: string
            model: string
            reasoningEffort?: string
          }) => Promise<unknown>
        }
      | undefined
    if (!sessionController?.selectModel) {
      throw new Error('sessionController.selectModel is not available on this host')
    }
    await sessionController.selectModel({
      sessionId,
      provider,
      model,
      ...(reasoningEffort ? { reasoningEffort } : {}),
    })
  }

  private async allocateScratchDir(): Promise<string | undefined> {
    if (!this.scratchRootDir) return undefined
    const now = new Date()
    const pad = (n: number) => String(n).padStart(2, '0')
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
    const shortId = randomBytes(3).toString('hex')
    const dir = join(this.scratchRootDir, `session-${stamp}-${shortId}`)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    return dir
  }

  async createLocalScratchSession(): Promise<{ sessionId: string; cwd?: string }> {
    return this.createLocalSession({})
  }

  private async createLocalSession(params: {
    workspaceId?: string
    cwd?: string
  }): Promise<{ sessionId: string; workspaceId?: string; cwd?: string }> {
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

    const workspaceId =
      params.workspaceId && params.workspaceId !== '__unassigned__' ? params.workspaceId : undefined

    // DSH's session.create accepts `workspaceId` OR `cwd`, never both.
    if (workspaceId) {
      const created = await sessionController.create({ workspaceId })
      if (!created?.sessionId) {
        throw new Error('failed to create remote session')
      }
      return { sessionId: String(created.sessionId), workspaceId }
    }

    // Unassigned ("无项目") session: allocate a dedicated per-session subdirectory under scratchRootDir
    // so each freeform session executes in its own isolated folder (matching other agent harnesses).
    const isolatedCwd = (await this.allocateScratchDir()) ?? params.cwd
    const created = await sessionController.create(isolatedCwd ? { cwd: isolatedCwd } : {})
    if (!created?.sessionId) {
      throw new Error('failed to create remote session')
    }
    return { sessionId: String(created.sessionId), ...(isolatedCwd ? { cwd: isolatedCwd } : {}) }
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
