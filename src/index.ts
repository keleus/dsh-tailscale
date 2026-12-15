/**
 * Host half of `dsh-tailscale`: Cordis service that manages an embedded Tailscale `tsnet`
 * userspace node (Go sidecar), providing bidirectional P2P remote access with zero OS virtual NIC
 * or system DNS modifications.
 */
import { spawn } from 'node:child_process'
import { randomInt, randomUUID } from 'node:crypto'
import { access, mkdir, readFile, writeFile, rename } from 'node:fs/promises'
import { homedir, hostname as osHostname } from 'node:os'
import { join, resolve } from 'node:path'
import { Service, type Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { registerTailscaleRoutes } from './api-routes.js'
import { ConnectionsStore, probeDirectConnection } from './connections-store.js'
import { detectPrimaryLanIpv4, ensureLanTlsIdentity } from './lan-tls.js'
import { PairingStore } from './pairing-store.js'
import { isValidPairingCode } from './rc-protocol.js'
import { RemoteControlClient, normalizeDeviceIcon } from './remote-control-client.js'
import { RemoteControlHost } from './remote-control-host.js'
import { SidecarManager } from './sidecar-manager.js'
import type {
  ConnectedRemoteDevice,
  ConnectionMode,
  ConnectionTestResult,
  DeviceIconId,
  IncomingAuthRequest,
  LoginParams,
  NodeStatus,
  PingResult,
  RemoteControlStateSnapshot,
  RemoteSessionDetail,
  SaveConnectionInput,
  SavedConnection,
  TailscaleApiSnapshot,
  TailscalePluginConfig,
} from './types.js'

export type * from './types.js'
export { SidecarManager, resolveDefaultBinaryPath } from './sidecar-manager.js'
export { ConnectionsStore, isTailnetPeerOrigin, normalizeTargetUrl, probeDirectConnection } from './connections-store.js'
export { RemoteControlHost } from './remote-control-host.js'
export { RemoteControlClient } from './remote-control-client.js'

export const TAILSCALE_DNS_SETTINGS_URL = 'https://login.tailscale.com/admin/dns'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Embedded Tailscale (tsnet) bidirectional P2P connectivity service. */
    tailscale: TailscaleService
  }
}

interface SavedListeners {
  tsnet?: { pairingCode: string; preferHttps: boolean }
  direct?: { origin: string; pairingCode: string }
}

interface PersistedPreferences {
  hostname?: string
  controlUrl?: string
  autoExpose?: boolean
  preferHttps?: boolean
  tailnetOutbound?: boolean
  tsnetEnabled?: boolean
  deviceName?: string
  deviceIcon?: DeviceIconId
}

function generateLanPairingCode(): string {
  const a = String(randomInt(0, 10000)).padStart(4, '0')
  const b = String(randomInt(0, 10000)).padStart(4, '0')
  return `${a}-${b}`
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
    tailnetOutbound: z.boolean().default(true),
    binaryPath: z.string(),
    directOrigin: z.string(),
    directCertFile: z.string(),
    directKeyFile: z.string(),
  })

  private readonly owner: Context
  private readonly pluginConfig: TailscalePluginConfig
  private readonly baseDir: string
  private readonly store: PairingStore
  private readonly tsnetStateDir: string
  private readonly prefsPath: string
  private readonly connectionsStore: ConnectionsStore
  private readonly sidecar: SidecarManager
  readonly remoteHost: RemoteControlHost
  readonly remoteClient: RemoteControlClient

  private prefs: PersistedPreferences = {}
  private autoExposedOnce = false
  private lifecycle: Promise<void> = Promise.resolve()
  private closing = false
  private tsnetRunning = false
  private readonly onlinePeerKeys = new Set<string>()

  constructor(ctx: Context, config?: Partial<TailscalePluginConfig>) {
    super(ctx, 'tailscale')
    this.owner = ctx
    this.pluginConfig = TailscaleService.Config(config ?? {})
    this.baseDir = defaultBaseDir(ctx, this.pluginConfig.stateDir)
    this.store = new PairingStore(this.baseDir)
    this.store.load()
    this.tsnetStateDir = join(this.baseDir, 'tsnet-state')
    this.prefsPath = join(this.baseDir, 'settings.json')
    this.connectionsStore = new ConnectionsStore(join(this.baseDir, 'connections.json'))

    this.sidecar = new SidecarManager({
      binaryPath: this.pluginConfig.binaryPath,
      hostname: this.effectiveHostname(),
      stateDir: this.tsnetStateDir,
    })

    this.remoteClient = new RemoteControlClient({
      store: this.store,
      sidecar: this.sidecar,
      getNodeHostname: () => this.effectiveHostname(),
      isTsnetRunning: () => this.tsnetRunning,
      isTailnetOutboundEnabled: () => this.effectiveTailnetOutbound(),
    })

    this.remoteHost = new RemoteControlHost({
      store: this.store,
      ctx,
      getNodeHostname: () => this.effectiveHostname(),
      getCustomDeviceName: () => this.prefs.deviceName,
      getCustomDeviceIcon: () => this.prefs.deviceIcon,
      scratchRootDir: join(this.baseDir, 'scratch'),
    })

    this.sidecar.on('state', (status: NodeStatus) => {
      this.tsnetRunning = status.backendState === 'Running'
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
          if (peer.id) newlyOnlineHints.push(peer.id)
        }
      }
      this.onlinePeerKeys.clear()
      for (const k of currentOnline) this.onlinePeerKeys.add(k)

      if (this.effectiveAutoExpose() && !status.expose.active && !this.autoExposedOnce && !this.closing) {
        this.autoExposedOnce = true
        void this.expose(this.store.get<SavedListeners>('listeners')?.tsnet).catch(() =>
          this.owner.logger?.warn?.('Tailscale automatic exposure failed'),
        )
      }
      if (newlyOnlineHints.length) this.remoteClient.notifyPeersOnline(newlyOnlineHints)
    })
  }

  async [Service.init](): Promise<void> {
    await Promise.all([this.loadPreferences(), this.connectionsStore.load()])
    await this.retireLegacyCredentials()
    await this.remoteHost.start()
    this.remoteClient.load()
    const ctx = this.owner

    ctx.effect(() => {
      const disposeRoutes = registerTailscaleRoutes(ctx, this)
      return async () => {
        this.closing = true
        disposeRoutes()
        this.remoteHost.disableBridge()
        await this.lifecycle
        this.remoteClient.dispose()
        await this.remoteHost.dispose()
        await this.sidecar.dispose()
      }
    }, 'dsh-tailscale: routes and sidecar lifecycle')

    const direct = this.store.get<SavedListeners>('listeners')?.direct
    if (direct && (!this.pluginConfig.directOrigin || direct.origin === this.pluginConfig.directOrigin)) {
      await this.directListener(true, direct.pairingCode, direct.origin).catch(() =>
        this.owner.logger?.warn?.('LAN listener restore failed'),
      )
    }

    // Auto-resume embedded tsnet node if explicitly enabled, previously logged in, or state exists on disk
    if (this.sidecar.isBinaryAvailable() && this.prefs.tsnetEnabled !== false) {
      const shouldResume =
        this.pluginConfig.autoStart ||
        this.prefs.tsnetEnabled === true ||
        (await hasSavedTsnetState(this.tsnetStateDir))
      if (shouldResume) {
        void this.exclusive(() => this.resumeTsnetSilently()).catch((err) => {
          this.owner.logger?.warn?.('dsh-tailscale auto-resume failed:', err)
        })
      }
    }
  }

  // All listener changes run in order, including logout and automatic startup.
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.lifecycle.then(() => {
      if (this.closing) throw new Error('Plugin closing')
      return work()
    })
    this.lifecycle = next.then(
      () => {},
      () => {},
    )
    return next
  }

  private async atomicSave(path: string, data: unknown) {
    await mkdir(this.baseDir, { recursive: true, mode: 0o700 })
    const tmp = path + '.' + randomUUID() + '.tmp'
    await writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600, flag: 'wx' })
    await rename(tmp, path)
  }

  private async retireLegacyCredentials() {
    // V1 bearer material cannot safely be upgraded to a device key.
    for (const name of ['remote-grants.json', 'remote-devices.json']) {
      const path = join(this.baseDir, name)
      try {
        const data = JSON.parse(await readFile(path, 'utf8'))
        if (data.version !== 1) continue
        if (name === 'remote-devices.json' && Array.isArray(data.devices)) {
          await this.connectionsStore.importAddresses(data.devices)
        }
        await this.atomicSave(path, { version: 2, retired: true })
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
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

  private async loadPreferences(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.prefsPath, 'utf8'))
      const { hostname, controlUrl, preferHttps, tailnetOutbound, tsnetEnabled, deviceName, deviceIcon } = raw
      this.prefs = {
        hostname,
        controlUrl,
        preferHttps,
        ...(typeof tailnetOutbound === 'boolean' ? { tailnetOutbound } : {}),
        tsnetEnabled,
        ...(typeof deviceName === 'string' && deviceName.trim() ? { deviceName: deviceName.trim().slice(0, 64) } : {}),
        ...(deviceIcon ? { deviceIcon: normalizeDeviceIcon(deviceIcon) } : {}),
        autoExpose:
          raw.autoExpose === false || raw.exposeActive === false || raw.serverPairingCode ? false : undefined,
      }
      await this.savePreferences({})
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
  }

  private async savePreferences(patch: Partial<PersistedPreferences>) {
    const next = { ...this.prefs, ...patch }
    await this.atomicSave(this.prefsPath, next)
    this.prefs = next
  }

  effectiveHostname(): string {
    return this.prefs.hostname?.trim() || this.pluginConfig.hostname?.trim() || defaultNodeHostname()
  }

  effectiveControlUrl(): string {
    return this.prefs.controlUrl?.trim() || this.pluginConfig.controlUrl?.trim() || ''
  }

  effectiveAutoExpose(): boolean {
    return (
      !!this.store.get<SavedListeners>('listeners')?.tsnet ||
      (this.prefs.autoExpose ?? this.pluginConfig.autoExpose)
    )
  }

  private saveListeners(patch: Partial<SavedListeners>) {
    this.store.save('listeners', { ...this.store.get<SavedListeners>('listeners'), ...patch })
  }

  effectivePreferHttps(): boolean {
    return this.prefs.preferHttps ?? this.pluginConfig.preferHttps
  }

  effectiveTailnetOutbound(): boolean {
    return this.prefs.tailnetOutbound ?? this.pluginConfig.tailnetOutbound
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
        tailnetOutbound: this.effectiveTailnetOutbound(),
        directOrigin: this.remoteHost.getDirectOrigin() ?? this.pluginConfig.directOrigin,
        directActive: this.remoteHost.directActive,
        directPairingCode: this.remoteHost.getDirectPairingCode(),
        directCertFingerprint: this.remoteHost.getDirectCertFingerprint(),
        deviceName: this.remoteHost.getDeviceName(),
        deviceIcon: this.remoteHost.getDeviceIcon(),
        scratchRootDir: join(this.baseDir, 'scratch'),
      },
      recentLogs: this.sidecar.getRecentLogs(),
    }
  }

  getRemoteControlState(): RemoteControlStateSnapshot {
    return {
      deviceName: this.remoteHost.getDeviceName(),
      deviceIcon: this.remoteHost.getDeviceIcon(),
      os: this.remoteHost.getOsName(),
      remoteControlOrigin: this.remoteHost.getOrigin(),
      incomingRequests: this.remoteHost.getIncomingRequests(),
      authorizedControllers: this.remoteHost.getAuthorizedControllers(),
      remoteDevices: this.remoteClient.listDevices(),
    }
  }

  async updateLocalDeviceProfile(patch: {
    name?: string
    icon?: DeviceIconId
  }): Promise<{ snapshot: TailscaleApiSnapshot; state: RemoteControlStateSnapshot }> {
    const nextPatch: Partial<PersistedPreferences> = {}
    if (patch.name !== undefined) {
      const cleaned = patch.name.trim().slice(0, 64)
      nextPatch.deviceName = cleaned || undefined
    }
    if (patch.icon !== undefined) {
      const icon = normalizeDeviceIcon(patch.icon)
      nextPatch.deviceIcon = icon === 'auto' ? undefined : icon
    }
    await this.savePreferences(nextPatch)
    return {
      snapshot: await this.getSnapshot(),
      state: this.getRemoteControlState(),
    }
  }

  updateRemoteDeviceProfile(
    deviceId: string,
    patch: { name?: string; icon?: DeviceIconId },
  ): { device: ConnectedRemoteDevice; state: RemoteControlStateSnapshot } {
    const device = this.remoteClient.updateDeviceProfile(deviceId, patch)
    return { device, state: this.getRemoteControlState() }
  }

  async createLocalScratchSession(): Promise<{ sessionId: string; cwd?: string }> {
    return this.remoteHost.createLocalScratchSession()
  }

  async decideIncomingAuth(
    requestId: string,
    approve: boolean,
  ): Promise<{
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

  login(params: LoginParams) {
    return this.exclusive(() => this.loginExclusive(params))
  }

  private async loginExclusive(params: LoginParams): Promise<TailscaleApiSnapshot> {
    const hostname = params.hostname?.trim() || this.effectiveHostname()
    const controlUrl = params.controlUrl !== undefined ? params.controlUrl.trim() : this.effectiveControlUrl()
    if (controlUrl && new URL(controlUrl).protocol !== 'https:') throw new Error('Control URL requires HTTPS')

    await this.sidecar.login({
      hostname,
      controlUrl: controlUrl || undefined,
      authKey: params.authKey,
      stateDir: this.tsnetStateDir,
      ephemeral: params.ephemeral,
      interactive: params.interactive,
    })
    await this.savePreferences({ hostname, controlUrl, tsnetEnabled: true })
    return this.getSnapshot()
  }

  logout() {
    this.autoExposedOnce = true
    this.remoteHost.disableBridge()
    this.tsnetRunning = false
    this.remoteClient.stopMode('tsnet')
    return this.exclusive(async () => {
      this.remoteHost.disableBridge()
      try {
        this.saveListeners({ tsnet: undefined })
        await this.sidecar.logout()
      } finally {
        await this.savePreferences({ tsnetEnabled: false, autoExpose: false })
      }
      return this.getSnapshot()
    })
  }

  expose(options?: { targetUrl?: string; preferHttps?: boolean; pairingCode?: string }) {
    return this.exclusive(async () => {
      if (options?.targetUrl !== undefined) throw new Error('Custom exposure targets are disabled')
      const targetUrl = this.remoteHost.getOrigin()
      if (!targetUrl) throw new Error('Private listener unavailable')
      const preferHttps = options?.preferHttps ?? this.effectivePreferHttps()
      const code = options?.pairingCode?.trim() ?? ''
      if (code && !isValidPairingCode(code))
        throw new Error('Use an 8-digit (or 8–128 character) pairing code')
      this.autoExposedOnce = true
      const bridgeKey = this.remoteHost.enableBridge(code)
      try {
        await this.sidecar.expose({ targetUrl, preferHttps, bridgeKey, pairingCodeRequired: Boolean(code) })
        await this.savePreferences({ preferHttps, autoExpose: false })
        this.saveListeners({ tsnet: { preferHttps, pairingCode: code } })
        return await this.getSnapshot()
      } catch (err) {
        this.remoteHost.disableBridge()
        await this.sidecar.unexpose().catch(() => {})
        throw err
      }
    })
  }

  unexpose() {
    this.autoExposedOnce = true
    this.remoteHost.disableBridge()
    return this.exclusive(async () => {
      this.remoteHost.disableBridge()
      try {
        this.saveListeners({ tsnet: undefined })
        await this.sidecar.unexpose()
      } finally {
        await this.savePreferences({ autoExpose: false })
      }
      return this.getSnapshot()
    })
  }

  directListener(enabled: boolean, code = '', preferredOrigin?: string) {
    return this.exclusive(async () => {
      const { directOrigin: cfgOrigin, directCertFile: certFile, directKeyFile: keyFile } = this.pluginConfig
      if (!enabled) {
        await this.remoteHost.stopDirect()
        this.saveListeners({ direct: undefined })
      } else {
        const trimmedCode = code.trim() || generateLanPairingCode()
        if (cfgOrigin && certFile && keyFile) {
          const started = await this.remoteHost.startDirect({ origin: cfgOrigin, certFile, keyFile }, trimmedCode)
          try {
            this.saveListeners({ direct: { origin: started.origin, pairingCode: trimmedCode } })
          } catch (err) {
            await this.remoteHost.stopDirect()
            throw err
          }
        } else {
          // Zero-config LAN direct mode: auto-detect private LAN IPv4 & auto-generate/persist self-signed ECDSA TLS cert.
          let targetOrigin = cfgOrigin || preferredOrigin
          let bindIp = ''
          if (targetOrigin) {
            try {
              const u = new URL(targetOrigin)
              bindIp = u.hostname.replace(/^\[|\]$/g, '')
            } catch {
              targetOrigin = undefined
            }
          }
          if (!targetOrigin || !bindIp) {
            bindIp = detectPrimaryLanIpv4()
            targetOrigin = `https://${bindIp}:0`
          }
          const tlsIdentity = await ensureLanTlsIdentity(this.baseDir, bindIp)
          const started = await this.remoteHost.startDirect(
            {
              origin: targetOrigin,
              certPem: tlsIdentity.certPem,
              keyPem: tlsIdentity.keyPem,
              fingerprint256: tlsIdentity.fingerprint256,
            },
            trimmedCode,
          )
          try {
            this.saveListeners({ direct: { origin: started.origin, pairingCode: trimmedCode } })
          } catch (err) {
            await this.remoteHost.stopDirect()
            throw err
          }
        }
      }
      return this.getSnapshot()
    })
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
    if (params.id) {
      const saved = this.connectionsStore.get(params.id)
      if (!saved || saved.mode !== 'direct') throw new Error('Unknown direct connection')
      targetUrl = saved.targetUrl
    }
    if (!targetUrl) throw new Error('targetUrl is required')
    return probeDirectConnection(targetUrl)
  }

  setTailnetOutbound(enabled: boolean) {
    return this.exclusive(async () => {
      await this.savePreferences({ tailnetOutbound: enabled })
      if (!enabled) {
        this.remoteClient.stopMode('tsnet')
      } else if (this.tsnetRunning) {
        this.remoteClient.resumeMode('tsnet')
      }
      return this.getSnapshot()
    })
  }

  async ping(target: string): Promise<PingResult> {
    if (!this.effectiveTailnetOutbound()) {
      throw new Error('Embedded tsnet outbound is disabled. Enable it in settings first.')
    }
    return this.sidecar.ping(target)
  }

  /**
   * Opens a verified Tailscale link in the host operating system's default web browser.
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
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      (trimmed !== TAILSCALE_DNS_SETTINGS_URL && trimmed !== this.sidecar.getCachedStatus().authUrl)
    ) {
      throw new Error('Only the active sign-in URL or Tailscale settings can be opened')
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
