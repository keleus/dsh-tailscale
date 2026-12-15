import { randomUUID } from 'node:crypto'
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
  lastError?: string
  lastSyncedAt?: string
  tree?: RemoteDeviceTree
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

  private clientId: string = `dsh-client-${randomUUID().slice(0, 8)}`
  private readonly devices = new Map<string, RuntimeRemoteDevice>()
  private readonly pollTimers = new Map<string, NodeJS.Timeout>()
  private disposed = false

  constructor(options: {
    filePath: string
    sidecar: SidecarManager
    getNodeHostname: () => string
  }) {
    this.filePath = options.filePath
    this.sidecar = options.sidecar
    this.getNodeHostname = options.getNodeHostname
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
    this.stopPoll(device.id)

    // 1. If we already have a stored grantToken, try fetching tree immediately!
    if (device.grantToken) {
      try {
        const treeRes = await this.fetchRemote<RemoteDeviceTree>(device, '/tailscale-rc/tree', {
          method: 'GET',
          requireAuth: true,
        })
        if (treeRes.ok && treeRes.data) {
          device.status = 'connected'
          device.tree = treeRes.data
          device.name = treeRes.data.deviceName || device.name
          device.hostname = treeRes.data.hostname || device.hostname
          device.os = treeRes.data.os || device.os
          device.lastSyncedAt = new Date().toISOString()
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
        device.status = 'error'
        device.lastError = err instanceof Error ? err.message : String(err)
        await this.persist()
        throw err
      }
    }

    // 2. Request explicit remote control authorization from the target device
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
            device.requestId = undefined
            device.verificationCode = undefined
            device.lastError = undefined
            if (res.data.deviceName) device.name = res.data.deviceName
            if (res.data.hostname) device.hostname = res.data.hostname
            if (res.data.os) device.os = res.data.os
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

  async refreshDeviceTree(deviceId: string): Promise<ConnectedRemoteDevice> {
    const device = this.requireConnectedDevice(deviceId)
    const res = await this.fetchRemote<RemoteDeviceTree>(device, '/tailscale-rc/tree', {
      method: 'GET',
      requireAuth: true,
    })
    if (res.status === 401) {
      device.grantToken = undefined
      device.status = 'disconnected'
      device.lastError = 'Remote authorization was revoked; reconnect to request approval again'
      await this.persist()
      throw new Error(device.lastError)
    }
    if (!res.ok || !res.data) {
      device.lastError = res.error || 'Failed to refresh remote device tree'
      throw new Error(device.lastError)
    }
    device.status = 'connected'
    device.tree = res.data
    device.name = res.data.deviceName || device.name
    device.hostname = res.data.hostname || device.hostname
    device.os = res.data.os || device.os
    device.lastError = undefined
    device.lastSyncedAt = new Date().toISOString()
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
    const device = this.devices.get(deviceId)
    if (!device) return
    if (device.tunnelId) {
      await this.sidecar.disconnect({ id: device.tunnelId }).catch(() => undefined)
      device.tunnelId = undefined
      device.localBaseUrl = undefined
    }
    device.status = 'disconnected'
    device.autoReconnect = false
    device.requestId = undefined
    device.verificationCode = undefined
    await this.persist()
  }

  /**
   * Automatically reconnects persisted authorized devices of the given transport mode
   * (`direct` on plugin startup, `tsnet` once the embedded Tailscale node reaches `Running`).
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
        try {
          await this.refreshDeviceTree(d.id)
        } catch (err) {
          d.lastError = err instanceof Error ? err.message : String(err)
        }
      }),
    )
  }

  async removeDevice(deviceId: string): Promise<boolean> {
    await this.disconnectDevice(deviceId)
    if (!this.devices.delete(deviceId)) return false
    await this.persist()
    return true
  }

  dispose(): void {
    this.disposed = true
    for (const timer of this.pollTimers.values()) {
      clearTimeout(timer)
    }
    this.pollTimers.clear()
  }
}
