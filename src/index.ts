/**
 * Host half of `dsh-tailscale`: Cordis service that manages an embedded Tailscale `tsnet`
 * userspace node (Go sidecar), providing bidirectional P2P remote access with zero OS virtual NIC
 * or system DNS modifications.
 */
import { spawn } from 'node:child_process'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir, hostname as osHostname } from 'node:os'
import { join, resolve } from 'node:path'
import { Service, type Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { registerTailscaleRoutes } from './api-routes.js'
import {
  ConnectionsStore,
  buildLaunchUrl,
  probeDirectConnection,
} from './connections-store.js'
import { RemoteControlClient } from './remote-control-client.js'
import { RemoteControlHost } from './remote-control-host.js'
import { SidecarManager } from './sidecar-manager.js'
import type {
  ConnectParams,
  ConnectedRemoteDevice,
  ConnectionMode,
  ConnectionTestResult,
  IncomingAuthRequest,
  LoginParams,
  NodeStatus,
  OpenConnectionResult,
  PingResult,
  RemoteControlStateSnapshot,
  RemoteSessionDetail,
  SaveConnectionInput,
  SavedConnection,
  TailscaleApiSnapshot,
  TailscalePluginConfig,
  TunnelStatus,
} from './types.js'

export type * from './types.js'
export { SidecarManager, resolveDefaultBinaryPath } from './sidecar-manager.js'
export { ConnectionsStore, buildLaunchUrl, normalizeTargetUrl, probeDirectConnection } from './connections-store.js'
export { RemoteControlHost } from './remote-control-host.js'
export { RemoteControlClient } from './remote-control-client.js'

export const TAILSCALE_DNS_SETTINGS_URL = 'https://login.tailscale.com/admin/dns'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Embedded Tailscale (tsnet) bidirectional P2P connectivity service. */
    tailscale: TailscaleService
  }
}

interface PersistedActiveTunnel {
  targetUrl: string
  localPort?: number
  insecureSkipVerify?: boolean
  pairingCode?: string
}

interface PersistedPreferences {
  hostname?: string
  controlUrl?: string
  autoExpose?: boolean
  preferHttps?: boolean
  serverPairingCode?: string
  /** Whether the user has logged into embedded tsnet (auto-resume across plugin reloads). */
  tsnetEnabled?: boolean
  /** Whether Server Expose was turned on (auto-restore once tsnet reaches Running). */
  exposeActive?: boolean
  /** Active client P2P tunnels to restore once tsnet reaches Running. */
  activeTunnels?: PersistedActiveTunnel[]
}

async function hasSavedTsnetState(tsnetStateDir: string): Promise<boolean> {
  try {
    await access(join(tsnetStateDir, 'tailscaled.state'))
    return true
  } catch {
    return false
  }
}

function defaultNodeHostname(): string {
  const raw = osHostname().split('.')[0] ?? 'node'
  const clean = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return `dsh-${clean || 'node'}`.slice(0, 63)
}

function defaultBaseDir(ctx: Context, explicit?: string): string {
  if (explicit && explicit.trim().length > 0) {
    return resolve(explicit)
  }
  const dshHome = process.env.DSH_HOME
  if (dshHome && dshHome.trim().length > 0) {
    return resolve(dshHome, 'tailscale')
  }
  // Check optional DSH homePaths service if present
  const maybeHome = (ctx as unknown as { get?: (name: string) => unknown }).get?.('homePaths') as
    | { resolve?: (...parts: string[]) => string }
    | undefined
  if (maybeHome?.resolve) {
    return maybeHome.resolve('tailscale')
  }
  return join(homedir(), '.dsh', 'tailscale')
}

export class TailscaleService extends Service {
  static inject = ['connection']

  static Config: z<Partial<TailscalePluginConfig>, TailscalePluginConfig> = z.object({
    hostname: z.string(),
    stateDir: z.string(),
    controlUrl: z.string(),
    autoStart: z.boolean().default(false),
    autoExpose: z.boolean().default(false),
    preferHttps: z.boolean().default(true),
    binaryPath: z.string(),
  })

  private readonly owner: Context
  private readonly pluginConfig: TailscalePluginConfig
  private readonly baseDir: string
  private readonly tsnetStateDir: string
  private readonly prefsPath: string
  private readonly connectionsStore: ConnectionsStore
  private readonly sidecar: SidecarManager
  readonly remoteHost: RemoteControlHost
  readonly remoteClient: RemoteControlClient

  private prefs: PersistedPreferences = {}
  private autoExposedOnce = false
  private restoredTsnetConnectionsOnce = false
  private tsnetRunning = false
  private lastExposeUrl: string | null = null
  private readonly onlinePeerKeys = new Set<string>()

  constructor(ctx: Context, config?: Partial<TailscalePluginConfig>) {
    super(ctx, 'tailscale')
    this.owner = ctx
    this.pluginConfig = TailscaleService.Config(config ?? {})
    this.baseDir = defaultBaseDir(ctx, this.pluginConfig.stateDir)
    this.tsnetStateDir = join(this.baseDir, 'tsnet-state')
    this.prefsPath = join(this.baseDir, 'settings.json')
    this.connectionsStore = new ConnectionsStore(join(this.baseDir, 'connections.json'))

    this.sidecar = new SidecarManager({
      binaryPath: this.pluginConfig.binaryPath,
      hostname: this.effectiveHostname(),
      stateDir: this.tsnetStateDir,
    })

    this.remoteClient = new RemoteControlClient({
      filePath: join(this.baseDir, 'remote-devices.json'),
      sidecar: this.sidecar,
      getNodeHostname: () => this.effectiveHostname(),
      isTsnetRunning: () => this.tsnetRunning,
      getCallbackInfo: (mode) => this.getCallbackInfoForMode(mode),
    })

    this.remoteHost = new RemoteControlHost({
      ctx,
      grantsFile: join(this.baseDir, 'remote-grants.json'),
      getLocalWebOrigin: () => this.getLocalDshOrigin(),
      getNodeHostname: () => this.effectiveHostname(),
      onPeerOnlineBroadcast: (payload) => this.remoteClient.handlePeerOnlineBroadcast(payload),
      postViaTsnet: (targetOrigin, path, body) => this.postToTsnetPeer(targetOrigin, path, body),
    })

    this.sidecar.on('state', (status: NodeStatus) => {
      this.tsnetRunning = status.backendState === 'Running'
      this.lastExposeUrl = status.expose.active ? (status.expose.publicUrl || null) : null
      if (!this.tsnetRunning) {
        this.onlinePeerKeys.clear()
        return
      }

      // Detect peers that just transitioned offline -> online in Tailscale NetMap
      const currentOnline = new Set<string>()
      const newlyOnlineHints: string[] = []
      for (const peer of status.peers ?? []) {
        if (!peer.online) continue
        const key = peer.id || peer.dnsName || peer.hostname
        if (!key) continue
        currentOnline.add(key)
        if (!this.onlinePeerKeys.has(key)) {
          if (peer.hostname) newlyOnlineHints.push(peer.hostname)
          if (peer.dnsName) newlyOnlineHints.push(peer.dnsName)
          for (const ip of peer.tailscaleIPs ?? []) newlyOnlineHints.push(ip)
        }
      }
      this.onlinePeerKeys.clear()
      for (const k of currentOnline) this.onlinePeerKeys.add(k)

      if (
        (this.effectiveAutoExpose() || this.prefs.exposeActive === true) &&
        !status.expose.active &&
        !this.autoExposedOnce
      ) {
        const origin = this.getExposeTargetOrigin()
        if (origin) {
          this.autoExposedOnce = true
          void this.sidecar
            .expose({
              targetUrl: origin,
              preferHttps: this.effectivePreferHttps(),
              pairingCode: this.effectiveServerPairingCode() || undefined,
            })
            .then(() => {
              void this.remoteHost.broadcastOnline(['tsnet'])
            })
            .catch(() => {
              this.autoExposedOnce = false
            })
        }
      }

      if (!this.restoredTsnetConnectionsOnce) {
        this.restoredTsnetConnectionsOnce = true
        void this.restoreTsnetConnections(status)
      } else if (newlyOnlineHints.length > 0) {
        this.remoteClient.notifyPeersOnline(newlyOnlineHints)
      }
    })
  }

  async [Service.init](): Promise<void> {
    await Promise.all([
      this.loadPreferences(),
      this.connectionsStore.load(),
      this.remoteHost.start(),
      this.remoteClient.load(),
    ])
    const ctx = this.owner

    ctx.effect(() => {
      const disposeRoutes = registerTailscaleRoutes(ctx, this)
      return async () => {
        disposeRoutes()
        this.remoteClient.dispose()
        await this.remoteHost.dispose()
        await this.sidecar.dispose()
      }
    }, 'dsh-tailscale: routes and sidecar lifecycle')

    // Immediately restore previously authorized LAN / direct remote-control devices
    // and broadcast online presence to any authorized direct controllers
    void this.remoteClient.reconnectSavedDevices('direct')
    void this.remoteHost.broadcastOnline(['direct'])

    // Auto-resume embedded tsnet node if explicitly enabled, previously logged in, or state exists on disk
    if (this.sidecar.isBinaryAvailable() && this.prefs.tsnetEnabled !== false) {
      const shouldResume =
        this.pluginConfig.autoStart ||
        this.prefs.tsnetEnabled === true ||
        (await hasSavedTsnetState(this.tsnetStateDir))
      if (shouldResume) {
        void this.resumeTsnetSilently().catch((err) => {
          this.owner.logger?.warn?.('dsh-tailscale auto-resume failed:', err)
        })
      }
    }
  }

  private getCallbackInfoForMode(mode: ConnectionMode): { url: string; mode: ConnectionMode } | null {
    if (mode === 'tsnet') {
      if (this.lastExposeUrl) {
        return { url: this.lastExposeUrl, mode: 'tsnet' }
      }
      return null
    }
    const localOrigin = this.remoteHost.getOrigin()
    return localOrigin ? { url: localOrigin, mode: 'direct' } : null
  }

  private async postToTsnetPeer(targetOrigin: string, path: string, body: unknown): Promise<void> {
    if (!this.tsnetRunning) return
    const status = await this.sidecar.status().catch(() => null)
    const existing = status?.tunnels.find((t) => {
      try {
        return new URL(t.targetUrl).origin === new URL(targetOrigin).origin
      } catch {
        return false
      }
    })
    let localOrigin = existing?.localUrl ?? null
    let tempTunnelId: string | null = null
    if (!localOrigin) {
      const tun = await this.sidecar.connect({ targetUrl: targetOrigin })
      localOrigin = tun.localUrl
      tempTunnelId = tun.id
    }
    try {
      const endpoint = new URL(path, localOrigin.endsWith('/') ? localOrigin : `${localOrigin}/`).toString()
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5_000),
      })
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`)
      }
    } finally {
      if (tempTunnelId) {
        await this.sidecar.disconnect({ id: tempTunnelId }).catch(() => undefined)
      }
    }
  }

  private async resumeTsnetSilently(): Promise<void> {
    await this.sidecar.login({
      hostname: this.effectiveHostname(),
      controlUrl: this.effectiveControlUrl() || undefined,
      stateDir: this.tsnetStateDir,
      interactive: false,
    })
  }

  private async restoreTsnetConnections(status: NodeStatus): Promise<void> {
    const existingTargets = new Set(status.tunnels.map((t) => t.targetUrl))
    const savedTunnels = Array.isArray(this.prefs.activeTunnels) ? this.prefs.activeTunnels : []
    for (const tun of savedTunnels) {
      if (!tun?.targetUrl || existingTargets.has(tun.targetUrl)) continue
      try {
        await this.sidecar.connect({
          targetUrl: tun.targetUrl,
          localPort: tun.localPort,
          insecureSkipVerify: tun.insecureSkipVerify,
          pairingCode: tun.pairingCode,
        })
        existingTargets.add(tun.targetUrl)
      } catch (err) {
        this.owner.logger?.warn?.('dsh-tailscale tunnel restore failed:', err)
      }
    }

    // Reconnect previously authorized tsnet remote-control devices
    await this.remoteClient.reconnectSavedDevices('tsnet')
  }

  private async rememberActiveTunnel(tun: PersistedActiveTunnel): Promise<void> {
    const current = Array.isArray(this.prefs.activeTunnels) ? this.prefs.activeTunnels : []
    const next = current.filter((item) => item.targetUrl !== tun.targetUrl)
    next.push({
      targetUrl: tun.targetUrl,
      ...(tun.localPort ? { localPort: tun.localPort } : {}),
      ...(tun.insecureSkipVerify ? { insecureSkipVerify: true } : {}),
      ...(tun.pairingCode ? { pairingCode: tun.pairingCode } : {}),
    })
    await this.savePreferences({ activeTunnels: next })
  }

  private async forgetActiveTunnel(targetUrl: string): Promise<void> {
    const current = Array.isArray(this.prefs.activeTunnels) ? this.prefs.activeTunnels : []
    const next = current.filter((item) => item.targetUrl !== targetUrl)
    if (next.length !== current.length) {
      await this.savePreferences({ activeTunnels: next })
    }
  }

  private async loadPreferences(): Promise<void> {
    try {
      const raw = await readFile(this.prefsPath, 'utf8')
      const parsed = JSON.parse(raw) as PersistedPreferences
      if (parsed && typeof parsed === 'object') {
        this.prefs = parsed
      }
    } catch {
      this.prefs = {}
    }
  }

  private async savePreferences(patch: Partial<PersistedPreferences>): Promise<void> {
    this.prefs = { ...this.prefs, ...patch }
    await mkdir(this.baseDir, { recursive: true, mode: 0o700 })
    await writeFile(this.prefsPath, JSON.stringify(this.prefs, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    })
  }

  effectiveHostname(): string {
    return (
      this.prefs.hostname?.trim() ||
      this.pluginConfig.hostname?.trim() ||
      defaultNodeHostname()
    )
  }

  effectiveControlUrl(): string {
    return this.prefs.controlUrl?.trim() || this.pluginConfig.controlUrl?.trim() || ''
  }

  effectiveAutoExpose(): boolean {
    return this.prefs.autoExpose ?? this.pluginConfig.autoExpose
  }

  effectivePreferHttps(): boolean {
    return this.prefs.preferHttps ?? this.pluginConfig.preferHttps
  }

  effectiveServerPairingCode(): string {
    return this.prefs.serverPairingCode?.trim() || ''
  }

  /** Reads the local DSH WebServer origin (e.g. `http://127.0.0.1:3080`) when mounted. */
  getLocalDshOrigin(): string | null {
    const webServer = this.owner.get('webServer')
    if (!webServer) return null
    try {
      return webServer.getOrigin()
    } catch {
      return null
    }
  }

  /**
   * Returns the loopback origin that tsnet Expose should reverse-proxy to.
   * Always prefers `remoteHost.getOrigin()` because it serves `/tailscale-rc/*` AND
   * transparently proxies all other routes to `ctx.webServer` when Web mode is active,
   * enabling Remote Control in BOTH DSH Desktop and DSH Web!
   */
  getExposeTargetOrigin(): string | null {
    return this.remoteHost.getOrigin() ?? this.getLocalDshOrigin()
  }

  async getSnapshot(): Promise<TailscaleApiSnapshot> {
    const status = await this.sidecar.status()
    return {
      status,
      localDshOrigin: this.getLocalDshOrigin(),
      remoteControlOrigin: this.remoteHost.getOrigin(),
      binaryAvailable: this.sidecar.isBinaryAvailable(),
      binaryPath: this.sidecar.getBinaryPath(),
      httpsSetupUrl: TAILSCALE_DNS_SETTINGS_URL,
      savedConnections: this.connectionsStore.list(),
      config: {
        hostname: this.effectiveHostname(),
        controlUrl: this.effectiveControlUrl(),
        autoStart: this.pluginConfig.autoStart,
        autoExpose: this.effectiveAutoExpose(),
        preferHttps: this.effectivePreferHttps(),
        serverPairingCode: this.effectiveServerPairingCode(),
      },
      recentLogs: this.sidecar.getRecentLogs(),
    }
  }

  getRemoteControlState(): RemoteControlStateSnapshot {
    return {
      deviceName: this.remoteHost.getDeviceName(),
      os: this.remoteHost.getOsName(),
      remoteControlOrigin: this.remoteHost.getOrigin(),
      incomingRequests: this.remoteHost.getIncomingRequests(),
      authorizedControllers: this.remoteHost.getAuthorizedControllers(),
      remoteDevices: this.remoteClient.listDevices(),
    }
  }

  async decideIncomingAuth(requestId: string, approve: boolean): Promise<{
    request: IncomingAuthRequest
    state: RemoteControlStateSnapshot
  }> {
    const request = await this.remoteHost.decideIncomingRequest(requestId, approve)
    return { request, state: this.getRemoteControlState() }
  }

  async revokeAuthorizedController(grantId: string): Promise<RemoteControlStateSnapshot> {
    const ok = await this.remoteHost.revokeGrant(grantId)
    if (!ok) throw new Error(`Grant ${grantId} not found`)
    return this.getRemoteControlState()
  }

  async connectRemoteDevice(params: {
    id?: string
    name?: string
    mode: ConnectionMode
    targetUrl: string
    pairingCode?: string
  }): Promise<{ device: ConnectedRemoteDevice; state: RemoteControlStateSnapshot }> {
    const device = await this.remoteClient.connectDevice(params)
    return { device, state: this.getRemoteControlState() }
  }

  async refreshRemoteDevice(deviceId: string): Promise<{
    device: ConnectedRemoteDevice
    state: RemoteControlStateSnapshot
  }> {
    const device = await this.remoteClient.refreshDeviceTree(deviceId)
    return { device, state: this.getRemoteControlState() }
  }

  async disconnectRemoteDevice(deviceId: string): Promise<RemoteControlStateSnapshot> {
    await this.remoteClient.disconnectDevice(deviceId)
    return this.getRemoteControlState()
  }

  async removeRemoteDevice(deviceId: string): Promise<RemoteControlStateSnapshot> {
    await this.remoteClient.removeDevice(deviceId)
    return this.getRemoteControlState()
  }

  async getRemoteSessionDetail(deviceId: string, sessionId: string): Promise<RemoteSessionDetail> {
    return this.remoteClient.getRemoteSession(deviceId, sessionId)
  }

  async login(params: LoginParams): Promise<TailscaleApiSnapshot> {
    const hostname = params.hostname?.trim() || this.effectiveHostname()
    const controlUrl = params.controlUrl !== undefined ? params.controlUrl.trim() : this.effectiveControlUrl()
    await this.savePreferences({ hostname, controlUrl, tsnetEnabled: true })

    await this.sidecar.login({
      hostname,
      controlUrl: controlUrl || undefined,
      authKey: params.authKey,
      stateDir: this.tsnetStateDir,
      ephemeral: params.ephemeral,
      interactive: params.interactive,
    })
    return this.getSnapshot()
  }

  async logout(): Promise<TailscaleApiSnapshot> {
    this.autoExposedOnce = false
    this.restoredTsnetConnectionsOnce = false
    await this.savePreferences({
      tsnetEnabled: false,
      exposeActive: false,
      activeTunnels: [],
    })
    await this.sidecar.logout()
    return this.getSnapshot()
  }

  async expose(options?: {
    targetUrl?: string
    preferHttps?: boolean
    pairingCode?: string
  }): Promise<TailscaleApiSnapshot> {
    const targetUrl = options?.targetUrl?.trim() || this.getExposeTargetOrigin()
    if (!targetUrl) {
      throw new Error(
        'Cannot determine local DSH or Remote Control loopback URL. Provide targetUrl explicitly.',
      )
    }
    const preferHttps = options?.preferHttps ?? this.effectivePreferHttps()
    const pairingCode =
      options?.pairingCode !== undefined
        ? options.pairingCode.trim()
        : this.effectiveServerPairingCode()
    await this.savePreferences({ preferHttps, serverPairingCode: pairingCode, exposeActive: true })
    await this.sidecar.expose({
      targetUrl,
      preferHttps,
      pairingCode: pairingCode || undefined,
    })
    // Notify authorized Tailscale controllers that this host is now reachable
    void this.remoteHost.broadcastOnline(['tsnet'])
    return this.getSnapshot()
  }

  async unexpose(): Promise<TailscaleApiSnapshot> {
    this.autoExposedOnce = false
    await this.savePreferences({ exposeActive: false })
    await this.sidecar.unexpose()
    return this.getSnapshot()
  }

  async saveConnection(input: SaveConnectionInput): Promise<{
    connection: SavedConnection
    snapshot: TailscaleApiSnapshot
  }> {
    const connection = await this.connectionsStore.save(input)
    const snapshot = await this.getSnapshot()
    return { connection, snapshot }
  }

  async deleteConnection(id: string): Promise<TailscaleApiSnapshot> {
    const removed = await this.connectionsStore.remove(id)
    if (!removed) {
      throw new Error(`Saved connection ${JSON.stringify(id)} not found`)
    }
    return this.getSnapshot()
  }

  async testConnection(params: {
    id?: string
    targetUrl?: string
    pairingCode?: string
  }): Promise<ConnectionTestResult> {
    let targetUrl = params.targetUrl?.trim()
    let pairingCode = params.pairingCode?.trim()
    if (params.id) {
      const saved = this.connectionsStore.get(params.id)
      if (!saved) {
        throw new Error(`Saved connection ${JSON.stringify(params.id)} not found`)
      }
      targetUrl = targetUrl || saved.targetUrl
      pairingCode = pairingCode ?? saved.pairingCode
    }
    if (!targetUrl) {
      throw new Error('targetUrl is required')
    }
    return probeDirectConnection(targetUrl, pairingCode)
  }

  async openSavedConnection(id: string): Promise<OpenConnectionResult> {
    const saved = this.connectionsStore.get(id)
    if (!saved) {
      throw new Error(`Saved connection ${JSON.stringify(id)} not found`)
    }
    const updated = (await this.connectionsStore.touchLastUsed(id)) ?? saved

    if (updated.mode === 'tsnet') {
      const tunnel = await this.sidecar.connect({
        targetUrl: updated.targetUrl,
        localPort: updated.localPort,
        insecureSkipVerify: updated.insecureSkipVerify,
        pairingCode: updated.pairingCode || undefined,
      })
      await this.rememberActiveTunnel({
        targetUrl: tunnel.targetUrl,
        localPort: updated.localPort,
        insecureSkipVerify: updated.insecureSkipVerify,
        pairingCode: updated.pairingCode || undefined,
      })
      const launchUrl = buildLaunchUrl(tunnel.localUrl, updated.pairingCode)
      const snapshot = await this.getSnapshot()
      return { connection: updated, launchUrl, tunnel, snapshot }
    }

    // Direct LAN / existing-P2P mode: no embedded tsnet tunnel needed
    const launchUrl = buildLaunchUrl(updated.targetUrl, updated.pairingCode)
    const snapshot = await this.getSnapshot()
    return { connection: updated, launchUrl, snapshot }
  }

  async connect(params: ConnectParams): Promise<{ tunnel: TunnelStatus; snapshot: TailscaleApiSnapshot }> {
    const tunnel = await this.sidecar.connect(params)
    await this.rememberActiveTunnel({
      targetUrl: tunnel.targetUrl,
      localPort: params.localPort,
      insecureSkipVerify: params.insecureSkipVerify,
      pairingCode: params.pairingCode,
    })
    const snapshot = await this.getSnapshot()
    return { tunnel, snapshot }
  }

  async disconnect(id: string): Promise<TailscaleApiSnapshot> {
    const before = await this.sidecar.status().catch(() => null)
    const matched = before?.tunnels.find((t) => t.id === id)
    await this.sidecar.disconnect({ id })
    if (matched?.targetUrl) {
      await this.forgetActiveTunnel(matched.targetUrl)
    }
    return this.getSnapshot()
  }

  async ping(target: string): Promise<PingResult> {
    return this.sidecar.ping(target)
  }

  /**
   * Opens an http(s) URL in the host operating system's default web browser.
   * Uses `spawn` with `shell: false` to prevent command injection and ensure links
   * open reliably even inside DSH Desktop (Electron) where `window.open` is restricted.
   */
  async openExternalUrl(rawUrl: string): Promise<string> {
    const trimmed = rawUrl.trim()
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      throw new Error(`Invalid URL: ${rawUrl}`)
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Only http:// and https:// URLs can be opened (got ${parsed.protocol})`)
    }

    const href = parsed.toString()
    let cmd: string
    let args: string[]
    if (process.platform === 'darwin') {
      cmd = 'open'
      args = [href]
    } else if (process.platform === 'win32') {
      cmd = 'rundll32'
      args = ['url.dll,FileProtocolHandler', href]
    } else {
      cmd = 'xdg-open'
      args = [href]
    }

    await new Promise<void>((resolveOpen, rejectOpen) => {
      const child = spawn(cmd, args, {
        detached: true,
        stdio: 'ignore',
        shell: false,
      })
      child.once('error', (err) => rejectOpen(new Error(`Failed to open browser (${cmd}): ${err.message}`)))
      child.once('spawn', () => {
        child.unref()
        resolveOpen()
      })
    })

    return href
  }
}

export default TailscaleService
