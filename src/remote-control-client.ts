import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { hostname as osHostname, platform as osPlatform } from 'node:os'
import { dirname } from 'node:path'
import { normalizeTargetUrl } from './connections-store.js'
import type { SidecarManager } from './sidecar-manager.js'
import type {
  ConnectedRemoteDevice,
  ConnectionMode,
  RemoteDeviceTree,
  RemoteSessionDetail,
} from './types.js'

interface PersistedRemoteDevice {
  id: string
  name: string
  hostname: string
  os: string
  mode: ConnectionMode
  targetUrl: string
  pairingCode?: string
  grantToken?: string
  /** Automatically reconnect on plugin startup / tsnet ready (default true when granted). */
  autoReconnect?: boolean
}

interface RuntimeRemoteDevice extends PersistedRemoteDevice {
  tunnelId?: string
  localBaseUrl?: string
  status: ConnectedRemoteDevice['status']
  verificationCode?: string
  requestId?: string
  reconnecting?: boolean
  retryCount?: number
  nextRetryAt?: string
  lastError?: string
  lastSyncedAt?: string
  tree?: RemoteDeviceTree
}

const DEFAULT_RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 30_000, 60_000]
const DEFAULT_HEALTH_CHECK_INTERVAL_MS = 20_000

export function computeOnlineGrantProof(grantToken: string): string {
  return createHash('sha256').update(`dsh-rc-online:${grantToken}`).digest('hex')
}

function safeHexEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  if (ba.length !== bb.length) return false
  return timingSafeEqual(ba, bb)
}

function normalizeHostHint(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.$/, '')
}

interface RemoteDevicesFile {
  version: 1
  clientId: string
  devices: PersistedRemoteDevice[]
}

function localClientName(): string {
  return osHostname().replace(/\.local$/i, '') || 'DSH Client'
}

function localOsName(): string {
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

/**
 * Controller-side manager for remote DSH devices:
 * - Establishes a tsnet loopback tunnel (or uses a direct LAN/P2P URL)
 * - Performs explicit authorization handshake (`auth/request` -> poll `auth/status`)
 * - Caches grant tokens, syncs remote device project/session trees, and forwards session/approval actions
 */
export class RemoteControlClient {
  private readonly filePath: string
  private readonly sidecar: SidecarManager
  private readonly getNodeHostname: () => string
  private readonly isTsnetRunning: () => boolean
  private readonly getCallbackInfo: (mode: ConnectionMode) => { url: string; mode: ConnectionMode } | null
  private readonly retryDelaysMs: number[]
  private readonly healthCheckIntervalMs: number

  private clientId: string = `dsh-client-${randomUUID().slice(0, 8)}`
  private readonly devices = new Map<string, RuntimeRemoteDevice>()
  private readonly pollTimers = new Map<string, NodeJS.Timeout>()
  private readonly reconnectTimers = new Map<string, NodeJS.Timeout>()
  private readonly inFlightReconnects = new Set<string>()
  private healthTimer: NodeJS.Timeout | null = null
  private disposed = false

  constructor(options: {
    filePath: string
    sidecar: SidecarManager
    getNodeHostname: () => string
    isTsnetRunning?: () => boolean
    getCallbackInfo?: (mode: ConnectionMode) => { url: string; mode: ConnectionMode } | null
    retryDelaysMs?: number[]
    healthCheckIntervalMs?: number
  }) {
    this.filePath = options.filePath
    this.sidecar = options.sidecar
    this.getNodeHostname = options.getNodeHostname
    this.isTsnetRunning = options.isTsnetRunning ?? (() => true)
    this.getCallbackInfo = options.getCallbackInfo ?? (() => null)
    this.retryDelaysMs =
      options.retryDelaysMs && options.retryDelaysMs.length > 0
        ? options.retryDelaysMs
        : DEFAULT_RETRY_DELAYS_MS
    this.healthCheckIntervalMs = options.healthCheckIntervalMs ?? DEFAULT_HEALTH_CHECK_INTERVAL_MS
  }

  async load(): Promise<void> {
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<RemoteDevicesFile>
      if (typeof parsed.clientId === 'string' && parsed.clientId.trim()) {
        this.clientId = parsed.clientId.trim()
      }
      if (Array.isArray(parsed.devices)) {
        this.devices.clear()
        for (const d of parsed.devices) {
          if (d && typeof d.id === 'string' && typeof d.targetUrl === 'string') {
            this.devices.set(d.id, {
              ...d,
              status: 'disconnected',
            })
          }
        }
      }
    } catch {
      this.devices.clear()
    }
  }

  private async persist(): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 })
    const devices: PersistedRemoteDevice[] = [...this.devices.values()].map((d) => ({
      id: d.id,
      name: d.name,
      hostname: d.hostname,
      os: d.os,
      mode: d.mode,
      targetUrl: d.targetUrl,
      ...(d.pairingCode ? { pairingCode: d.pairingCode } : {}),
      ...(d.grantToken ? { grantToken: d.grantToken } : {}),
      ...(d.autoReconnect !== undefined ? { autoReconnect: d.autoReconnect } : {}),
    }))
    const payload: RemoteDevicesFile = {
      version: 1,
      clientId: this.clientId,
      devices,
    }
    const tmp = `${this.filePath}.${randomUUID()}.tmp`
    await writeFile(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 })
    await rename(tmp, this.filePath)
  }

  private toPublic(d: RuntimeRemoteDevice): ConnectedRemoteDevice {
    return {
      id: d.id,
      name: d.name,
      hostname: d.hostname,
      os: d.os,
      mode: d.mode,
      targetUrl: d.targetUrl,
      ...(d.pairingCode ? { pairingCode: d.pairingCode } : {}),
      ...(d.tunnelId ? { tunnelId: d.tunnelId } : {}),
      ...(d.localBaseUrl ? { localBaseUrl: d.localBaseUrl } : {}),
      status: d.status,
      ...(d.verificationCode ? { verificationCode: d.verificationCode } : {}),
      ...(d.requestId ? { requestId: d.requestId } : {}),
      hasGrant: Boolean(d.grantToken),
      ...(d.reconnecting ? { reconnecting: true } : {}),
      ...(d.retryCount ? { retryCount: d.retryCount } : {}),
      ...(d.nextRetryAt ? { nextRetryAt: d.nextRetryAt } : {}),
      ...(d.lastError ? { lastError: d.lastError } : {}),
      ...(d.lastSyncedAt ? { lastSyncedAt: d.lastSyncedAt } : {}),
      ...(d.tree ? { tree: d.tree } : {}),
    }
  }

  listDevices(): ConnectedRemoteDevice[] {
    return [...this.devices.values()].map((d) => this.toPublic(d))
  }

  private stopPoll(deviceId: string): void {
    const t = this.pollTimers.get(deviceId)
    if (t) {
      clearTimeout(t)
      this.pollTimers.delete(deviceId)
    }
  }

  private stopReconnect(deviceId: string): void {
    const t = this.reconnectTimers.get(deviceId)
    if (t) {
      clearTimeout(t)
      this.reconnectTimers.delete(deviceId)
    }
  }

  private ensureHealthMonitor(): void {
    if (this.disposed || this.healthTimer || this.healthCheckIntervalMs <= 0) return
    this.healthTimer = setInterval(() => {
      if (this.disposed) return
      for (const d of this.devices.values()) {
        if (d.status !== 'connected' || !d.grantToken || d.autoReconnect === false) continue
        if (this.inFlightReconnects.has(d.id)) continue
        void this.probeConnectedDevice(d.id)
      }
    }, this.healthCheckIntervalMs)
    this.healthTimer.unref?.()
  }

  private async probeConnectedDevice(deviceId: string): Promise<void> {
    const device = this.devices.get(deviceId)
    if (!device || device.status !== 'connected' || !device.grantToken || this.disposed) return
    this.inFlightReconnects.add(deviceId)
    try {
      await this.refreshDeviceTree(deviceId, 8_000)
    } catch {
      const cur = this.devices.get(deviceId)
      if (!cur || this.disposed) return
      if (cur.grantToken && cur.autoReconnect !== false) {
        cur.status = 'disconnected'
        cur.lastError = '对方离线，后台自动重连中…'
        this.scheduleReconnect(deviceId, false)
      }
    } finally {
      this.inFlightReconnects.delete(deviceId)
    }
  }

  private async ensureBaseUrl(device: RuntimeRemoteDevice): Promise<string> {
    if (device.mode === 'direct') {
      device.localBaseUrl = device.targetUrl
      return device.targetUrl
    }
    // Reuse active tsnet tunnel if present
    if (device.localBaseUrl && device.tunnelId) {
      const status = await this.sidecar.status()
      if (status.tunnels.some((t) => t.id === device.tunnelId)) {
        return device.localBaseUrl
      }
    }
    const tun = await this.sidecar.connect({
      targetUrl: device.targetUrl,
      pairingCode: device.pairingCode || undefined,
    })
    device.tunnelId = tun.id
    device.localBaseUrl = tun.localUrl
    return tun.localUrl
  }

  private async fetchRemote<T>(
    device: RuntimeRemoteDevice,
    path: string,
    init: { method?: 'GET' | 'POST'; body?: unknown; requireAuth?: boolean; timeoutMs?: number } = {},
  ): Promise<{ status: number; ok: boolean; data?: T; error?: string }> {
    const baseUrl = await this.ensureBaseUrl(device)
    const url = new URL(path, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`).toString()
    const headers: Record<string, string> = {
      accept: 'application/json',
    }
    if (init.body !== undefined) {
      headers['content-type'] = 'application/json'
    }
    if (device.pairingCode) {
      headers['X-DSH-Pairing-Code'] = device.pairingCode
    }
    if (init.requireAuth !== false && device.grantToken) {
      headers.authorization = `Bearer ${device.grantToken}`
    }
    const cb = this.getCallbackInfo(device.mode)
    if (cb?.url) {
      headers['X-DSH-Callback-Url'] = cb.url
      headers['X-DSH-Callback-Mode'] = cb.mode
    }

    const res = await fetch(url, {
      method: init.method ?? 'GET',
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(init.timeoutMs ?? 12_000),
    })

    let parsed: { ok?: boolean; data?: T; error?: string } | null = null
    try {
      parsed = (await res.json()) as { ok?: boolean; data?: T; error?: string }
    } catch {
      return {
        status: res.status,
        ok: false,
        error: `HTTP ${res.status}: ${res.statusText}`,
      }
    }

    return {
      status: res.status,
      ok: res.ok && parsed?.ok === true,
      data: parsed?.data,
      error: parsed?.error ?? (res.ok ? undefined : `HTTP ${res.status}`),
    }
  }

  async connectDevice(params: {
    id?: string
    name?: string
    mode: ConnectionMode
    targetUrl: string
    pairingCode?: string
  }): Promise<ConnectedRemoteDevice> {
    const mode: ConnectionMode = params.mode === 'tsnet' ? 'tsnet' : 'direct'
    const normalizedUrl = normalizeTargetUrl(params.targetUrl, mode)

    let device: RuntimeRemoteDevice | undefined
    if (params.id) {
      device = this.devices.get(params.id)
    }
    if (!device) {
      for (const existing of this.devices.values()) {
        if (existing.targetUrl === normalizedUrl && existing.mode === mode) {
          device = existing
          break
        }
      }
    }

    if (!device) {
      const host = new URL(normalizedUrl).hostname
      device = {
        id: `dev-${randomUUID().slice(0, 8)}`,
        name: params.name?.trim() || host,
        hostname: host,
        os: 'unknown',
        mode,
        targetUrl: normalizedUrl,
        pairingCode: params.pairingCode?.trim() || undefined,
        status: 'disconnected',
      }
      this.devices.set(device.id, device)
    } else {
      if (params.name?.trim()) device.name = params.name.trim()
      if (params.pairingCode !== undefined) {
        device.pairingCode = params.pairingCode.trim() || undefined
      }
      device.targetUrl = normalizedUrl
      device.mode = mode
    }

    device.autoReconnect = true
    device.lastError = undefined
    device.retryCount = 0
    device.nextRetryAt = undefined
    device.reconnecting = false
    this.stopPoll(device.id)
    this.stopReconnect(device.id)

    // 1. If we already have a stored grantToken, try fetching tree immediately!
    if (device.grantToken) {
      try {
        const treeRes = await this.fetchRemote<RemoteDeviceTree>(device, '/tailscale-rc/tree', {
          method: 'GET',
          requireAuth: true,
        })
        if (treeRes.ok && treeRes.data) {
          device.status = 'connected'
          device.reconnecting = false
          device.retryCount = 0
          device.nextRetryAt = undefined
          device.tree = treeRes.data
          device.name = treeRes.data.deviceName || device.name
          device.hostname = treeRes.data.hostname || device.hostname
          device.os = treeRes.data.os || device.os
          device.lastSyncedAt = new Date().toISOString()
          this.ensureHealthMonitor()
          await this.persist()
          return this.toPublic(device)
        }
        if (treeRes.status === 401) {
          // Previously granted token was revoked; re-request authorization
          device.grantToken = undefined
        } else {
          throw new Error(treeRes.error || `Failed to reach remote device (HTTP ${treeRes.status})`)
        }
      } catch (err) {
        device.status = 'disconnected'
        device.lastError = err instanceof Error ? err.message : String(err)
        await this.persist()
        if (device.grantToken) {
          this.scheduleReconnect(device.id, false)
        }
        throw err
      }
    }

    // 2. Request explicit remote control authorization from the target device
    const callback = this.getCallbackInfo(device.mode)
    try {
      const authRes = await this.fetchRemote<{
        requestId: string
        verificationCode: string
        status: string
        deviceName?: string
        hostname?: string
        os?: string
      }>(device, '/tailscale-rc/auth/request', {
        method: 'POST',
        requireAuth: false,
        body: {
          clientId: this.clientId,
          clientName: localClientName(),
          clientHost: this.getNodeHostname(),
          clientOs: localOsName(),
          ...(callback?.url ? { callbackUrl: callback.url, callbackMode: callback.mode } : {}),
        },
      })

      if (!authRes.ok || !authRes.data?.requestId) {
        throw new Error(authRes.error || 'Failed to initiate remote control authorization')
      }

      device.status = 'pending-approval'
      device.requestId = authRes.data.requestId
      device.verificationCode = authRes.data.verificationCode
      if (authRes.data.deviceName) device.name = authRes.data.deviceName
      if (authRes.data.hostname) device.hostname = authRes.data.hostname
      if (authRes.data.os) device.os = authRes.data.os
      await this.persist()

      this.scheduleAuthPoll(device.id, authRes.data.requestId, Date.now() + 5 * 60_000)
      return this.toPublic(device)
    } catch (err) {
      device.status = 'error'
      device.lastError = err instanceof Error ? err.message : String(err)
      await this.persist()
      throw err
    }
  }

  private scheduleAuthPoll(deviceId: string, requestId: string, deadlineMs: number): void {
    this.stopPoll(deviceId)
    if (this.disposed) return

    const timer = setTimeout(async () => {
      this.pollTimers.delete(deviceId)
      if (this.disposed) return
      const device = this.devices.get(deviceId)
      if (!device || device.status !== 'pending-approval' || device.requestId !== requestId) {
        return
      }
      if (Date.now() > deadlineMs) {
        device.status = 'error'
        device.lastError = 'Remote authorization timed out'
        device.requestId = undefined
        device.verificationCode = undefined
        return
      }

      try {
        const res = await this.fetchRemote<{
          status: string
          grantToken?: string
          deviceName?: string
          hostname?: string
          os?: string
        }>(device, `/tailscale-rc/auth/status?requestId=${encodeURIComponent(requestId)}`, {
          method: 'GET',
          requireAuth: false,
          timeoutMs: 6_000,
        })

        if (res.ok && res.data) {
          if (res.data.status === 'approved' && res.data.grantToken) {
            device.grantToken = res.data.grantToken
            device.autoReconnect = true
            device.status = 'connected'
            device.reconnecting = false
            device.retryCount = 0
            device.nextRetryAt = undefined
            device.requestId = undefined
            device.verificationCode = undefined
            device.lastError = undefined
            if (res.data.deviceName) device.name = res.data.deviceName
            if (res.data.hostname) device.hostname = res.data.hostname
            if (res.data.os) device.os = res.data.os
            this.ensureHealthMonitor()
            await this.persist()
            await this.refreshDeviceTree(deviceId).catch(() => undefined)
            return
          }
          if (res.data.status === 'rejected') {
            device.status = 'rejected'
            device.lastError = 'Authorization rejected by remote device'
            device.requestId = undefined
            device.verificationCode = undefined
            return
          }
          if (res.data.status === 'expired') {
            device.status = 'error'
            device.lastError = 'Authorization request expired'
            device.requestId = undefined
            device.verificationCode = undefined
            return
          }
        }
      } catch {
        // Keep polling until deadline on transient network blips
      }

      this.scheduleAuthPoll(deviceId, requestId, deadlineMs)
    }, 1_500)

    this.pollTimers.set(deviceId, timer)
  }

  private requireConnectedDevice(deviceId: string): RuntimeRemoteDevice {
    const device = this.devices.get(deviceId)
    if (!device) {
      throw new Error(`Remote device ${deviceId} not found`)
    }
    if (!device.grantToken) {
      throw new Error(`Remote device "${device.name}" is not authorized yet`)
    }
    return device
  }

  async refreshDeviceTree(deviceId: string, timeoutMs = 12_000): Promise<ConnectedRemoteDevice> {
    const device = this.requireConnectedDevice(deviceId)
    const res = await this.fetchRemote<RemoteDeviceTree>(device, '/tailscale-rc/tree', {
      method: 'GET',
      requireAuth: true,
      timeoutMs,
    })
    if (res.status === 401) {
      this.stopReconnect(deviceId)
      device.grantToken = undefined
      device.status = 'disconnected'
      device.reconnecting = false
      device.retryCount = 0
      device.nextRetryAt = undefined
      device.lastError = 'Remote authorization was revoked; reconnect to request approval again'
      await this.persist()
      throw new Error(device.lastError)
    }
    if (!res.ok || !res.data) {
      device.lastError = res.error || 'Failed to refresh remote device tree'
      throw new Error(device.lastError)
    }
    this.stopReconnect(deviceId)
    device.status = 'connected'
    device.reconnecting = false
    device.retryCount = 0
    device.nextRetryAt = undefined
    device.tree = res.data
    device.name = res.data.deviceName || device.name
    device.hostname = res.data.hostname || device.hostname
    device.os = res.data.os || device.os
    device.lastError = undefined
    device.lastSyncedAt = new Date().toISOString()
    this.ensureHealthMonitor()
    return this.toPublic(device)
  }

  async getRemoteSession(deviceId: string, sessionId: string): Promise<RemoteSessionDetail> {
    const device = this.requireConnectedDevice(deviceId)
    const res = await this.fetchRemote<RemoteSessionDetail>(
      device,
      `/tailscale-rc/sessions/${encodeURIComponent(sessionId)}/events`,
      { method: 'GET', requireAuth: true },
    )
    if (!res.ok || !res.data) {
      throw new Error(res.error || 'Failed to fetch remote session')
    }
    return res.data
  }

  async createRemoteSession(
    deviceId: string,
    workspaceId?: string,
    cwd?: string,
  ): Promise<{ sessionId: string; workspaceId?: string; device: ConnectedRemoteDevice }> {
    const device = this.requireConnectedDevice(deviceId)
    const res = await this.fetchRemote<{ sessionId: string; workspaceId?: string }>(
      device,
      '/tailscale-rc/sessions/create',
      { method: 'POST', requireAuth: true, body: { workspaceId, cwd } },
    )
    if (!res.ok || !res.data?.sessionId) {
      throw new Error(res.error || 'Failed to create remote session')
    }
    const updatedDevice = await this.refreshDeviceTree(deviceId).catch(() => this.toPublic(device))
    return {
      sessionId: res.data.sessionId,
      workspaceId: res.data.workspaceId,
      device: updatedDevice,
    }
  }

  async sendRemotePrompt(deviceId: string, sessionId: string, text: string): Promise<void> {
    const device = this.requireConnectedDevice(deviceId)
    const res = await this.fetchRemote(
      device,
      `/tailscale-rc/sessions/${encodeURIComponent(sessionId)}/prompt`,
      { method: 'POST', requireAuth: true, body: { text }, timeoutMs: 20_000 },
    )
    if (!res.ok) {
      throw new Error(res.error || 'Failed to send prompt to remote session')
    }
  }

  async cancelRemoteSession(deviceId: string, sessionId: string): Promise<void> {
    const device = this.requireConnectedDevice(deviceId)
    const res = await this.fetchRemote(
      device,
      `/tailscale-rc/sessions/${encodeURIComponent(sessionId)}/cancel`,
      { method: 'POST', requireAuth: true, body: {} },
    )
    if (!res.ok) {
      throw new Error(res.error || 'Failed to cancel remote session')
    }
  }

  async decideRemoteApproval(
    deviceId: string,
    approvalId: string,
    decision: 'allowed-once' | 'rejected',
  ): Promise<void> {
    const device = this.requireConnectedDevice(deviceId)
    const res = await this.fetchRemote(
      device,
      `/tailscale-rc/approvals/${encodeURIComponent(approvalId)}/decide`,
      { method: 'POST', requireAuth: true, body: { decision } },
    )
    if (!res.ok) {
      throw new Error(res.error || 'Failed to submit remote approval decision')
    }
  }

  async answerRemoteQuestion(
    deviceId: string,
    questionId: string,
    answers: Record<string, string | string[]>,
  ): Promise<void> {
    const device = this.requireConnectedDevice(deviceId)
    const res = await this.fetchRemote(
      device,
      `/tailscale-rc/questions/${encodeURIComponent(questionId)}/answer`,
      { method: 'POST', requireAuth: true, body: { answers } },
    )
    if (!res.ok) {
      throw new Error(res.error || 'Failed to submit remote question answer')
    }
  }

  async disconnectDevice(deviceId: string): Promise<void> {
    this.stopPoll(deviceId)
    this.stopReconnect(deviceId)
    const device = this.devices.get(deviceId)
    if (!device) return
    if (device.tunnelId) {
      await this.sidecar.disconnect({ id: device.tunnelId }).catch(() => undefined)
      device.tunnelId = undefined
      device.localBaseUrl = undefined
    }
    device.status = 'disconnected'
    device.autoReconnect = false
    device.reconnecting = false
    device.retryCount = 0
    device.nextRetryAt = undefined
    device.requestId = undefined
    device.verificationCode = undefined
    await this.persist()
  }

  /**
   * Schedules background exponential-backoff reconnection for a paired offline device.
   * When `immediate` is true, fires right away (e.g. triggered by peer-online event or broadcast).
   */
  scheduleReconnect(deviceId: string, immediate = false): void {
    if (this.disposed) return
    const device = this.devices.get(deviceId)
    if (
      !device ||
      !device.grantToken ||
      device.autoReconnect === false ||
      device.status === 'connected' ||
      device.status === 'pending-approval'
    ) {
      return
    }

    this.stopReconnect(deviceId)
    device.reconnecting = true

    if (device.mode === 'tsnet' && !this.isTsnetRunning()) {
      device.nextRetryAt = undefined
      return
    }

    const attemptIndex = Math.min(device.retryCount ?? 0, this.retryDelaysMs.length - 1)
    const delayMs = immediate ? 0 : this.retryDelaysMs[attemptIndex]!
    device.nextRetryAt = new Date(Date.now() + delayMs).toISOString()

    const timer = setTimeout(() => {
      this.reconnectTimers.delete(deviceId)
      void this.attemptBackgroundReconnect(deviceId)
    }, delayMs)
    timer.unref?.()
    this.reconnectTimers.set(deviceId, timer)
  }

  private async attemptBackgroundReconnect(deviceId: string): Promise<void> {
    if (this.disposed || this.inFlightReconnects.has(deviceId)) return
    const device = this.devices.get(deviceId)
    if (
      !device ||
      !device.grantToken ||
      device.autoReconnect === false ||
      device.status === 'connected' ||
      device.status === 'pending-approval'
    ) {
      return
    }
    if (device.mode === 'tsnet' && !this.isTsnetRunning()) {
      device.reconnecting = true
      device.nextRetryAt = undefined
      return
    }

    this.inFlightReconnects.add(deviceId)
    try {
      await this.refreshDeviceTree(deviceId, 8_000)
    } catch {
      const cur = this.devices.get(deviceId)
      if (!cur || this.disposed) return
      // If grantToken was cleared (401 revoked), stop retrying
      if (!cur.grantToken || cur.autoReconnect === false) {
        cur.reconnecting = false
        cur.nextRetryAt = undefined
        return
      }
      cur.status = 'disconnected'
      cur.retryCount = (cur.retryCount ?? 0) + 1
      cur.lastError = '对方离线，后台自动重连中…'
      this.scheduleReconnect(deviceId, false)
    } finally {
      this.inFlightReconnects.delete(deviceId)
    }
  }

  /**
   * Automatically reconnects persisted authorized devices of the given transport mode
   * (`direct` on plugin startup, `tsnet` once the embedded Tailscale node reaches `Running`).
   * Devices that are currently offline enter background exponential-backoff retry automatically.
   */
  async reconnectSavedDevices(mode: ConnectionMode): Promise<void> {
    if (this.disposed) return
    const candidates = [...this.devices.values()].filter(
      (d) =>
        d.mode === mode &&
        Boolean(d.grantToken) &&
        d.autoReconnect !== false &&
        d.status !== 'connected' &&
        d.status !== 'pending-approval',
    )
    await Promise.allSettled(
      candidates.map(async (d) => {
        if (this.disposed) return
        d.retryCount = 0
        await this.attemptBackgroundReconnect(d.id)
      }),
    )
  }

  /**
   * Event-driven instant wake-up when Tailscale NetMap reports peer(s) came back online.
   */
  notifyPeersOnline(hints: string[]): void {
    if (this.disposed || !this.isTsnetRunning()) return
    const normalized = new Set(hints.map(normalizeHostHint).filter(Boolean))
    for (const d of this.devices.values()) {
      if (
        d.mode !== 'tsnet' ||
        !d.grantToken ||
        d.autoReconnect === false ||
        d.status === 'connected' ||
        d.status === 'pending-approval'
      ) {
        continue
      }
      if (normalized.size > 0) {
        let targetHost = ''
        try {
          targetHost = normalizeHostHint(new URL(d.targetUrl).hostname)
        } catch {
          targetHost = normalizeHostHint(d.targetUrl)
        }
        const devHost = normalizeHostHint(d.hostname)
        const devShort = devHost.split('.')[0] ?? devHost
        const targetShort = targetHost.split('.')[0] ?? targetHost
        const matched =
          normalized.has(targetHost) ||
          normalized.has(devHost) ||
          normalized.has(devShort) ||
          normalized.has(targetShort)
        if (!matched) continue
      }
      d.retryCount = 0
      this.scheduleReconnect(d.id, true)
    }
  }

  /**
   * Handles an active "I'm online!" wake-up broadcast from a controlled host (`POST /tailscale-rc/peer/online`).
   * Verifies `grantProof === sha256("dsh-rc-online:" + grantToken)` so unauthenticated callers cannot trigger dials.
   */
  handlePeerOnlineBroadcast(payload: {
    grantProof?: string
    deviceName?: string
    hostname?: string
    os?: string
  }): { matched: boolean; deviceId?: string } {
    const proof = typeof payload.grantProof === 'string' ? payload.grantProof.trim().toLowerCase() : ''
    if (!proof || proof.length !== 64) {
      return { matched: false }
    }
    for (const d of this.devices.values()) {
      if (!d.grantToken) continue
      const expected = computeOnlineGrantProof(d.grantToken)
      if (!safeHexEqual(expected, proof)) continue

      if (payload.deviceName) d.name = payload.deviceName
      if (payload.hostname) d.hostname = payload.hostname
      if (payload.os) d.os = payload.os

      if (d.autoReconnect !== false) {
        d.retryCount = 0
        if (d.status === 'connected') {
          void this.refreshDeviceTree(d.id, 8_000).catch(() => undefined)
        } else {
          this.scheduleReconnect(d.id, true)
        }
      }
      return { matched: true, deviceId: d.id }
    }
    return { matched: false }
  }

  async removeDevice(deviceId: string): Promise<boolean> {
    await this.disconnectDevice(deviceId)
    if (!this.devices.delete(deviceId)) return false
    await this.persist()
    return true
  }

  dispose(): void {
    this.disposed = true
    if (this.healthTimer) {
      clearInterval(this.healthTimer)
      this.healthTimer = null
    }
    for (const timer of this.pollTimers.values()) {
      clearTimeout(timer)
    }
    this.pollTimers.clear()
    for (const timer of this.reconnectTimers.values()) {
      clearTimeout(timer)
    }
    this.reconnectTimers.clear()
  }
}
