import type { PairingStore } from './pairing-store.js'
import { X509Certificate, randomUUID } from 'node:crypto'
import { request as httpsRequest } from 'node:https'
import { hostname, platform } from 'node:os'
import { checkServerIdentity, type TLSSocket } from 'node:tls'
import { normalizeTargetUrl, isTailnetPeerOrigin } from './connections-store.js'
import { LAN_CERT_CN, isPrivateLanAddress } from './lan-tls.js'
import {
  encodeCall,
  endpoint,
  isValidPairingCode,
  newIdentity,
  normalizePairingCode,
  responseLimit,
  restoreIdentity,
} from './rc-protocol.js'
import type { SidecarManager } from './sidecar-manager.js'
import type {
  ConnectedRemoteDevice,
  ConnectionMode,
  DeviceIconId,
  RemoteDeviceTree,
  RemoteSessionDetail,
} from './types.js'

interface Device {
  view: ConnectedRemoteDevice
  identity?: ReturnType<typeof newIdentity>
  abort: AbortController
  epoch?: string
  paused?: boolean
  timer?: NodeJS.Timeout
  peerId?: string
  grantId?: string
  certFingerprint?: string
  checking?: boolean
  missedChecks?: number
}

interface Result {
  status: number
  peerId?: string
  certFingerprint?: string
  body: { ok?: boolean; data?: unknown; error?: string; code?: string; epoch?: string }
}

async function directCall(
  origin: string,
  body: string,
  signal: AbortSignal,
  tlsOpts: { pinnedFingerprint?: string; allowLanTofu?: boolean } = {},
): Promise<Result> {
  if (!origin.startsWith('https://') || process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0')
    throw new Error('HTTPS required')
  const u = new URL(origin)
  const targetIp = u.hostname.replace(/^\[|\]$/g, '')
  const isPrivate = isPrivateLanAddress(targetIp)

  return new Promise<Result>((resolveCall, rejectCall) => {
    if (signal.aborted) {
      rejectCall(signal.reason ?? new Error('Aborted'))
      return
    }
    let settled = false
    const finishErr = (err: unknown) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      rejectCall(err instanceof Error ? err : new Error(String(err)))
    }
    const finishOk = (res: Result) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      resolveCall(res)
    }

    let verifiedFingerprint = ''

    const req = httpsRequest(
      {
        hostname: targetIp,
        port: u.port ? Number(u.port) : 443,
        path: endpoint,
        method: 'POST',
        headers: {
          host: u.host,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
        // Fresh TLS context (never reuse globalAgent's cached SecureContext or sockets across CA/cert changes)
        agent: false,
        // Verify on `secureConnect` BEFORE writing any request bytes (never leak pairing codes to untrusted peers)
        rejectUnauthorized: false,
      },
      (res) => {
        let size = 0
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > responseLimit) {
            req.destroy()
            finishErr(new Error('Remote response too large'))
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            finishOk({
              status: res.statusCode ?? 0,
              certFingerprint: verifiedFingerprint || undefined,
              body: parsed,
            })
          } catch (err) {
            finishErr(err)
          }
        })
        res.on('error', finishErr)
      },
    )

    req.on('socket', (rawSocket) => {
      const tlsSocket = rawSocket as TLSSocket
      tlsSocket.once('secureConnect', () => {
        const peerCert = tlsSocket.getPeerCertificate(true)
        const fingerprint256 = typeof peerCert?.fingerprint256 === 'string' ? peerCert.fingerprint256 : ''
        let verified =
          tlsSocket.authorized === true &&
          Boolean(peerCert?.raw) &&
          checkServerIdentity(targetIp, peerCert) === undefined

        if (!verified) {
          if (!isPrivate || !fingerprint256 || !peerCert?.raw) {
            req.destroy()
            finishErr(new Error('fetch failed: untrusted TLS certificate'))
            return
          }
          if (tlsOpts.pinnedFingerprint) {
            if (fingerprint256 === tlsOpts.pinnedFingerprint) {
              verified = true
            } else {
              req.destroy()
              finishErr(new Error('TLS certificate fingerprint mismatch'))
              return
            }
          } else if (tlsOpts.allowLanTofu) {
            try {
              const x509 = new X509Certificate(peerCert.raw)
              if (peerCert.subject?.CN === LAN_CERT_CN && Boolean(x509.checkIP(targetIp))) {
                verified = true
              }
            } catch {
              verified = false
            }
          }
        } else if (tlsOpts.pinnedFingerprint && fingerprint256 && fingerprint256 !== tlsOpts.pinnedFingerprint) {
          req.destroy()
          finishErr(new Error('TLS certificate fingerprint mismatch'))
          return
        }

        if (!verified) {
          req.destroy()
          finishErr(new Error('fetch failed: untrusted TLS certificate'))
          return
        }

        verifiedFingerprint = fingerprint256
        req.end(body)
      })
    })

    const onAbort = () => {
      req.destroy()
      finishErr(signal.reason ?? new Error('Aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    req.on('error', (err) => finishErr(new Error(`fetch failed: ${err.message}`)))
  })
}

const VALID_DEVICE_ICONS = new Set<DeviceIconId>([
  'auto',
  'mac-mini',
  'macbook',
  'desktop',
  'windows',
  'linux',
  'server',
  'apple',
])

export function normalizeDeviceIcon(raw: unknown): DeviceIconId {
  if (typeof raw === 'string' && VALID_DEVICE_ICONS.has(raw as DeviceIconId)) {
    return raw as DeviceIconId
  }
  return 'auto'
}

interface SavedDevice {
  view: Pick<
    ConnectedRemoteDevice,
    'id' | 'name' | 'customName' | 'icon' | 'mode' | 'targetUrl' | 'hostname' | 'os' | 'requestId' | 'verificationCode'
  >
  privateKey: string
  peerId?: string
  grantId?: string
  certFingerprint?: string
  paused?: boolean
}

type Options = {
  store?: PairingStore
  sidecar: SidecarManager
  getNodeHostname: () => string
  isTsnetRunning?: () => boolean
  isTailnetOutboundEnabled?: () => boolean
  retryDelaysMs?: number[]
  healthCheckIntervalMs?: number
  missedChecksBeforeDisconnect?: number
}

export class RemoteControlClient {
  private readonly devices = new Map<string, Device>()
  private disposed = false
  constructor(private readonly options: Options) {}

  load() {
    for (const saved of this.options.store?.get<SavedDevice[]>('devices') ?? []) {
      const { view, privateKey, peerId, grantId, certFingerprint, paused } = saved
      if (
        normalizeTargetUrl(view.targetUrl, view.mode) !== view.targetUrl ||
        (view.mode === 'tsnet' && !peerId) ||
        (!grantId && !view.requestId)
      )
        throw new Error('Invalid stored device')
      const d: Device = {
        view: { ...view, hasGrant: !!grantId, status: grantId ? 'disconnected' : 'pending-approval' },
        identity: restoreIdentity(privateKey),
        peerId,
        grantId,
        certFingerprint,
        paused,
        abort: new AbortController(),
      }
      this.devices.set(view.id, d)
    }
    for (const d of this.devices.values()) {
      if (d.grantId) void this.check(d)
      else void this.poll(d)
    }
  }

  private persist(exclude?: Device) {
    if (!this.options.store) return
    const devices: SavedDevice[] = []
    for (const d of this.devices.values()) {
      if (d === exclude || !d.identity || (!d.grantId && !d.view.requestId)) continue
      const { id, name, customName, icon, mode, targetUrl, hostname, os, requestId, verificationCode } = d.view
      devices.push({
        view: {
          id,
          name,
          ...(customName ? { customName } : {}),
          ...(icon ? { icon } : {}),
          mode,
          targetUrl,
          hostname,
          os,
          requestId,
          verificationCode,
        },
        privateKey: d.identity.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url'),
        peerId: d.peerId,
        grantId: d.grantId,
        ...(d.certFingerprint ? { certFingerprint: d.certFingerprint } : {}),
        paused: d.paused,
      })
    }
    this.options.store.save('devices', devices)
  }

  listDevices() {
    return [...this.devices.values()].map((d) => ({ ...d.view }))
  }

  private stop(d: Device) {
    clearTimeout(d.timer)
    d.abort.abort()
    d.grantId = undefined
    d.identity = undefined
    Object.assign(d.view, {
      hasGrant: false,
      status: 'disconnected',
      tree: undefined,
      reconnecting: undefined,
      requestId: undefined,
      verificationCode: undefined,
      retryCount: undefined,
      nextRetryAt: undefined,
    })
  }

  private schedule(d: Device, ms: number, job: () => Promise<void>) {
    clearTimeout(d.timer)
    if (d.abort.signal.aborted) return
    d.timer = setTimeout(() => {
      if (!d.abort.signal.aborted) void job().catch(() => {})
    }, ms)
    d.timer.unref()
  }

  private async call<T>(
    d: Device,
    action: string,
    args: Record<string, unknown> = {},
    timeout = 20_000,
    retried = false,
  ): Promise<T> {
    d.abort.signal.throwIfAborted()
    const key = d.identity
    if (!key) throw new Error('Disconnected')
    const body = encodeCall(key.privateKey, {
      ...args,
      action,
      publicKey: key.publicKey,
      grantId: d.grantId,
      epoch: d.epoch,
    })
    const signal = AbortSignal.any([d.abort.signal, AbortSignal.timeout(timeout)])
    const { mode, targetUrl } = d.view
    if (mode === 'tsnet' && this.options.isTailnetOutboundEnabled?.() === false) {
      throw new Error('Embedded tsnet outbound is disabled. Enable it in settings to dial Tailnet peers.')
    }
    const result =
      mode === 'tsnet'
        ? await this.options.sidecar.call<Result>(
            'remoteCall',
            { targetUrl, peerId: d.peerId, body },
            timeout,
            signal,
          )
        : await directCall(targetUrl, body, signal, {
            pinnedFingerprint: d.certFingerprint,
            allowLanTofu: action === 'pair',
          })
    signal.throwIfAborted()
    if (mode === 'tsnet') {
      if (!result.peerId || (d.peerId && d.peerId !== result.peerId)) throw new Error('Peer identity changed')
      d.peerId = result.peerId
    } else if (result.certFingerprint) {
      if (d.certFingerprint && d.certFingerprint !== result.certFingerprint) {
        throw new Error('TLS certificate fingerprint mismatch')
      }
      d.certFingerprint = result.certFingerprint
    }
    const epoch = result.body?.epoch
    if (
      result.status === 409 &&
      d.grantId &&
      !retried &&
      typeof epoch === 'string' &&
      /^[\w-]{43}$/.test(epoch)
    ) {
      d.epoch = epoch
      return this.call<T>(d, action, args, timeout, true)
    }
    if (result.status === 401 || result.status === 403) {
      const code = result.body?.code
      if ((code === 'revoked' && d.grantId) || (code === 'expired' && action === 'poll')) {
        if (this.devices.get(d.view.id) === d) this.persist(d)
        this.stop(d)
        d.view.lastError = code === 'revoked' ? 'Pairing revoked' : 'Pairing expired'
        throw new Error(d.view.lastError)
      }
      throw new Error('Request rejected (HTTP ' + result.status + ')')
    }
    if (result.status !== 200 || result.body?.ok !== true || result.body.data == null) {
      throw new Error('Remote request failed (HTTP ' + result.status + ')')
    }
    return result.body.data as T
  }

  async connectDevice(params: {
    id?: string
    name?: string
    mode: ConnectionMode
    targetUrl: string
    pairingCode?: string
  }) {
    if (this.disposed) throw new Error('Disposed')
    let mode = params.mode
    if (mode === 'direct' && isTailnetPeerOrigin(params.targetUrl)) {
      mode = 'tsnet'
    }
    if (mode === 'tsnet' && this.options.isTailnetOutboundEnabled?.() === false) {
      throw new Error('Embedded tsnet outbound is disabled. Enable it in settings to dial Tailnet peers.')
    }
    const targetUrl = normalizeTargetUrl(params.targetUrl, mode)
    const previous = params.id
      ? this.devices.get(params.id)
      : [...this.devices.values()].find((d) => d.view.targetUrl === targetUrl && d.view.mode === mode)
    if (params.id && (!previous || previous.view.targetUrl !== targetUrl || previous.view.mode !== mode)) {
      throw new Error('Device target changed. Pair as a new device.')
    }
    if (previous?.grantId && !previous.abort.signal.aborted) return this.refreshDeviceTree(previous.view.id)
    const code = normalizePairingCode(params.pairingCode ?? '')
    if ((mode === 'direct' && !code) || (code && !isValidPairingCode(code)))
      throw new Error('Use an 8-digit (or 8–128 character) pairing code')
    if (previous?.view.status === 'pending-approval') return { ...previous.view }
    if (previous) this.stop(previous)
    const name = new URL(targetUrl).hostname
    const view: ConnectedRemoteDevice = {
      id: previous?.view.id ?? randomUUID(),
      name: params.name || name,
      mode,
      targetUrl,
      hostname: name,
      os: 'unknown',
      status: 'pending-approval',
      hasGrant: false,
    }
    const d: Device = { view, identity: newIdentity(), abort: new AbortController() }
    this.devices.set(view.id, d)
    try {
      const r = await this.call<{ requestId: string; verificationCode: string }>(d, 'pair', {
        clientHost: this.options.getNodeHostname(),
        clientName: hostname(),
        clientOs: platform(),
        code,
      })
      if (
        typeof r.requestId !== 'string' ||
        !/^[\w-]{43}$/.test(r.requestId) ||
        typeof r.verificationCode !== 'string' ||
        !/^\d{3}-\d{3}$/.test(r.verificationCode)
      )
        throw new Error('Invalid pairing response')
      view.requestId = r.requestId
      view.verificationCode = r.verificationCode
      this.persist()
      this.schedule(d, 1200, () => this.poll(d))
      return { ...view }
    } catch (err) {
      this.stop(d)
      view.status = 'error'
      view.lastError = err instanceof Error ? err.message : 'Pairing failed'
      throw err
    }
  }

  // Only the host expires pending requests. It may already have granted
  // access while this controller was offline.
  private async poll(d: Device): Promise<void> {
    try {
      if (
        d.view.mode === 'tsnet' &&
        (this.options.isTsnetRunning?.() === false || this.options.isTailnetOutboundEnabled?.() === false)
      )
        throw new Error('Offline')
      const r = await this.call<{ status: string; grantId?: string; epoch?: string }>(
        d,
        'poll',
        { requestId: d.view.requestId },
        6000,
      )
      if (r.status === 'rejected') {
        this.persist(d)
        this.stop(d)
        d.view.status = 'rejected'
        return
      }
      if (r.status === 'approved' && typeof r.grantId === 'string' && /^[\w-]{43}$/.test(r.grantId)) {
        d.grantId = r.grantId
        d.epoch = r.epoch
        d.view.hasGrant = true
        d.view.verificationCode = d.view.requestId = undefined
        try {
          this.persist()
        } catch {
          // The durable pending record can still recover this approval.
          d.view.lastError = 'Could not save approval'
        }
        await this.check(d)
        return
      }
    } catch {
      if (d.abort.signal.aborted) return
      this.schedule(d, 10000, () => this.poll(d))
      return
    }
    this.schedule(d, 1500, () => this.poll(d))
  }

  private async check(d: Device, strict = false) {
    if (d.paused || d.checking || d.abort.signal.aborted || !d.grantId) return
    if (d.view.mode === 'tsnet' && this.options.isTailnetOutboundEnabled?.() === false) {
      d.missedChecks = 0
      Object.assign(d.view, {
        status: 'disconnected',
        tree: undefined,
        reconnecting: undefined,
        retryCount: undefined,
        nextRetryAt: undefined,
        lastError: 'Embedded tsnet outbound is disabled',
      })
      return
    }
    d.checking = true
    try {
      if (d.view.mode === 'tsnet' && this.options.isTsnetRunning?.() === false) throw new Error('Offline')
      const tree = await this.call<RemoteDeviceTree>(d, 'tree', {}, 10_000)
      if (
        !Array.isArray(tree.projects) ||
        tree.projects.some(
          (p) =>
            !p ||
            typeof p.workspaceId !== 'string' ||
            typeof p.title !== 'string' ||
            !Array.isArray(p.sessions) ||
            p.sessions.some((s) => !s || typeof s.sessionId !== 'string' || typeof s.title !== 'string'),
        ) ||
        typeof tree.deviceName !== 'string' ||
        typeof tree.hostname !== 'string' ||
        typeof tree.os !== 'string'
      )
        throw new Error('Invalid tree')
      d.missedChecks = 0
      Object.assign(d.view, {
        tree,
        status: 'connected',
        reconnecting: undefined,
        retryCount: undefined,
        lastSyncedAt: new Date().toISOString(),
        lastError: undefined,
        nextRetryAt: undefined,
        os: tree.os,
        hostname: tree.hostname,
        ...(!d.view.customName && tree.deviceName ? { name: tree.deviceName } : {}),
        ...(!d.view.icon && tree.deviceIcon && tree.deviceIcon !== 'auto'
          ? { icon: normalizeDeviceIcon(tree.deviceIcon) }
          : {}),
      })
      const interval = this.options.healthCheckIntervalMs ?? 20_000
      if (interval > 0) this.schedule(d, interval, () => this.check(d))
    } catch (err) {
      if (d.abort.signal.aborted) return
      const delays = this.options.retryDelaysMs ?? [5000, 10000, 20000, 30000, 60000]
      const maxMissed = Math.max(1, this.options.missedChecksBeforeDisconnect ?? 2)
      const tsnetDown = d.view.mode === 'tsnet' && this.options.isTsnetRunning?.() === false
      // Tolerate a single transient heartbeat failure while already connected so brief network
      // blips do not unmount the active remote conversation panel or discard unsent prompt drafts.
      if (!strict && !tsnetDown && d.view.status === 'connected' && (d.missedChecks ?? 0) + 1 < maxMissed) {
        d.missedChecks = (d.missedChecks ?? 0) + 1
        const quickRetryMs = Math.min(delays[0] ?? 5000, 3000)
        this.schedule(d, quickRetryMs, () => this.check(d))
        return
      }
      d.missedChecks = 0
      const count = d.view.retryCount ?? 0
      const delay = delays[Math.min(count, delays.length - 1)] ?? 60_000
      Object.assign(d.view, {
        status: 'disconnected',
        tree: undefined,
        retryCount: count + 1,
        reconnecting: true,
        lastError: err instanceof Error ? err.message : 'Offline',
        nextRetryAt: new Date(Date.now() + delay).toISOString(),
      })
      this.schedule(d, delay, () => this.check(d))
    } finally {
      d.checking = false
    }
  }

  notifyPeersOnline(hints: string[]) {
    if (this.options.isTailnetOutboundEnabled?.() === false) return
    for (const d of this.devices.values()) {
      if (
        d.view.mode === 'tsnet' &&
        !d.paused &&
        d.grantId &&
        d.view.status !== 'connected' &&
        d.peerId &&
        hints.includes(d.peerId)
      ) {
        d.view.retryCount = 0
        void this.check(d)
      }
    }
  }

  private device(id: string, connected = true) {
    const d = this.devices.get(id)
    if (!d?.grantId || d.abort.signal.aborted || (connected && d.view.status !== 'connected'))
      throw new Error('Device disconnected or authorization revoked')
    return d
  }

  async refreshDeviceTree(id: string) {
    const d = this.device(id, false)
    if (d.paused) {
      d.paused = false
      try {
        this.persist()
      } catch (err) {
        d.paused = true
        throw err
      }
    }
    await this.check(d, true)
    if (d.view.status !== 'connected') throw new Error(d.view.lastError || 'Device disconnected')
    return { ...d.view }
  }
  async getRemoteSession(id: string, sessionId: string) {
    const data = await this.call<RemoteSessionDetail>(this.device(id), 'events', { sessionId })
    if (
      data.sessionId !== sessionId ||
      !Array.isArray(data.events) ||
      !Array.isArray(data.pendingApprovals) ||
      !Array.isArray(data.pendingQuestions)
    )
      throw new Error('Invalid session response')
    return data
  }
  async createRemoteSession(id: string, workspaceId?: string, cwd?: string) {
    const created = await this.call<{ sessionId: string; workspaceId?: string }>(this.device(id), 'create', {
      workspaceId,
      cwd,
    })
    return { ...created, device: await this.refreshDeviceTree(id) }
  }
  async sendRemotePrompt(id: string, sessionId: string, text: string) {
    await this.call(this.device(id), 'prompt', { sessionId, text })
  }
  async cancelRemoteSession(id: string, sessionId: string) {
    await this.call(this.device(id), 'cancel', { sessionId })
  }
  async setRemoteSessionPermission(id: string, sessionId: string, preset: string) {
    await this.call(this.device(id), 'setPermission', { sessionId, preset })
  }
  async selectRemoteSessionModel(
    id: string,
    sessionId: string,
    provider: string,
    model: string,
    reasoningEffort?: string,
  ) {
    await this.call(this.device(id), 'selectModel', { sessionId, provider, model, reasoningEffort })
  }
  async decideRemoteApproval(id: string, approvalId: string, decision: 'allowed-once' | 'rejected') {
    await this.call(this.device(id), 'approval', { approvalId, decision })
  }
  async answerRemoteQuestion(id: string, questionId: string, answers: Record<string, string | string[]>) {
    await this.call(this.device(id), 'answer', { questionId, answers })
  }
  private suspend(d: Device, paused: boolean) {
    const next: Device = {
      ...d,
      paused,
      checking: false,
      timer: undefined,
      abort: new AbortController(),
      view: {
        ...d.view,
        status: 'disconnected',
        tree: undefined,
        reconnecting: paused ? undefined : true,
        lastError: undefined,
        retryCount: undefined,
        nextRetryAt: undefined,
      },
    }
    this.devices.set(d.view.id, next)
    if (paused) {
      try {
        this.persist()
      } catch (err) {
        this.devices.set(d.view.id, d)
        throw err
      }
    }
    this.stop(d)
    if (!paused) void this.check(next)
  }

  async disconnectDevice(id: string) {
    const d = this.devices.get(id)
    if (!d) return
    if (d.grantId) this.suspend(d, true)
    else await this.forget(d, false)
  }

  private async forget(d: Device, remove: boolean) {
    const final =
      d.grantId || d.view.requestId ? { ...d, abort: new AbortController(), view: { ...d.view } } : undefined
    this.persist(d)
    this.stop(d)
    if (remove) this.devices.delete(d.view.id)
    if (final)
      await this.call(
        final,
        final.grantId ? 'unpair' : 'withdraw',
        { requestId: final.view.requestId },
        2500,
      ).catch(() => {})
  }
  updateDeviceProfile(id: string, patch: { name?: string; icon?: DeviceIconId }): ConnectedRemoteDevice {
    const d = this.devices.get(id)
    if (!d) throw new Error(`Remote device ${id} not found`)
    if (patch.name !== undefined) {
      const cleaned = patch.name.trim().slice(0, 64)
      if (cleaned) {
        d.view.name = cleaned
        d.view.customName = true
      } else {
        d.view.customName = undefined
        d.view.name = d.view.tree?.deviceName || d.view.hostname || new URL(d.view.targetUrl).hostname
      }
    }
    if (patch.icon !== undefined) {
      const nextIcon = normalizeDeviceIcon(patch.icon)
      d.view.icon = nextIcon === 'auto' ? undefined : nextIcon
    }
    this.persist()
    return { ...d.view }
  }
  async removeDevice(id: string) {
    const d = this.devices.get(id)
    if (!d) return false
    await this.forget(d, true)
    return true
  }
  stopMode(mode: ConnectionMode) {
    for (const d of this.devices.values()) {
      if (d.view.mode !== mode || d.paused) continue
      if (d.grantId) this.suspend(d, false)
      else if (!d.view.requestId) this.stop(d)
    }
  }
  resumeMode(mode: ConnectionMode) {
    if (this.disposed) return
    for (const d of this.devices.values()) {
      if (d.view.mode !== mode || d.paused) continue
      if (d.grantId && d.view.status !== 'connected') {
        d.view.retryCount = 0
        void this.check(d)
      } else if (!d.grantId && d.view.requestId) {
        void this.poll(d)
      }
    }
  }
  dispose() {
    this.disposed = true
    for (const d of this.devices.values()) this.stop(d)
    this.devices.clear()
  }
}
