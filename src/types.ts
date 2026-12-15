/** Shared protocol and API types between the Go tsnet sidecar, DSH Host plugin, and Browser Settings UI. */

export type ConnectionMode = 'direct' | 'tsnet'

export type DeviceIconId =
  | 'auto'
  | 'mac-mini'
  | 'macbook'
  | 'desktop'
  | 'windows'
  | 'linux'
  | 'server'
  | 'apple'

export interface SelfInfo {
  id: string
  hostname: string
  dnsName: string
  tailscaleIPs: string[]
  certDomains: string[]
  httpsCertsEnabled: boolean
  httpsSetupUrl?: string
  loginName?: string
  displayName?: string
  tailnetName?: string
  online: boolean
}

export interface PeerInfo {
  id: string
  hostname: string
  dnsName: string
  tailscaleIPs: string[]
  os?: string
  online: boolean
  active: boolean
  curAddr?: string
  relay?: string
  isDshCandidate: boolean
  httpsUrl?: string
  httpUrl?: string
}

export interface ExposeStatus {
  active: boolean
  targetUrl?: string
  publicUrl?: string
  scheme?: 'https' | 'http' | string
  httpsEnabled: boolean
  httpsNotice?: string
  httpsSetupUrl?: string
  pairingCodeRequired: boolean
  error?: string
}

export interface TunnelStatus {
  id: string
  targetUrl: string
  localUrl: string
  localPort: number
  createdAt: string
  lastError?: string
}

export interface NodeStatus {
  running: boolean
  backendState: string
  hostname: string
  stateDir: string
  controlUrl?: string
  authUrl?: string
  self?: SelfInfo
  peers: PeerInfo[]
  expose: ExposeStatus
  tunnels: TunnelStatus[]
  lastError?: string
}

export interface PingResult {
  target: string
  direct: boolean
  endpoint?: string
  derpRegionCode?: string
  derpRegionId?: number
  latencyMs: number
  error?: string
}

export interface SidecarLogEntry {
  timestamp: string
  level: 'info' | 'warn' | 'error'
  message: string
}

export interface LoginParams {
  hostname?: string
  authKey?: string
  controlUrl?: string
  stateDir?: string
  ephemeral?: boolean
  /** When false, silently resumes an existing tsnet state without triggering interactive OAuth login. */
  interactive?: boolean
}

export interface ExposeParams {
  targetUrl: string
  preferHttps: boolean
  bridgeKey: string
  pairingCodeRequired: boolean
}

export interface SavedConnection {
  id: string
  name: string
  mode: ConnectionMode
  targetUrl: string
  createdAt: string
  updatedAt: string
  lastUsedAt?: string
}

export interface SaveConnectionInput {
  id?: string
  name: string
  mode: ConnectionMode
  targetUrl: string
}

export interface ConnectionTestResult {
  reachable: boolean
  status?: number
  isHttps: boolean
  latencyMs: number
  error?: string
}

export interface TailscalePluginConfig {
  /** Node hostname shown in the Tailscale admin console (default: dsh-<machine>). */
  hostname?: string
  /** Directory storing tsnet keys & settings (default: $DSH_HOME/tailscale). */
  stateDir?: string
  /** Optional custom Control URL (e.g. Headscale). Empty uses official Tailscale control plane. */
  controlUrl?: string
  /** Automatically start the embedded tsnet node when DSH boots. */
  autoStart: boolean
  /** Automatically expose local DSH over Tailscale HTTPS/HTTP once logged in. */
  autoExpose: boolean
  /** Require Tailscale HTTPS, never silently downgrade. */
  preferHttps: boolean
  /** Allow outbound connections to other Tailnet peers via this plugin's embedded tsnet node (no OS Tailscale/DNS required). */
  tailnetOutbound: boolean
  /** Optional direct HTTPS endpoint bound only on explicit enable. */
  directOrigin?: string
  directCertFile?: string
  directKeyFile?: string
  /** Optional explicit path to the compiled Go sidecar binary. */
  binaryPath?: string
}

export interface TailscaleApiSnapshot {
  status: NodeStatus
  localDshOrigin: string | null
  /** Loopback origin of this plugin's built-in remote-control HTTP server (always available, even in DSH Desktop). */
  remoteControlOrigin: string | null
  binaryAvailable: boolean
  binaryPath: string | null
  httpsSetupUrl: string
  savedConnections: SavedConnection[]
  config: {
    hostname: string
    controlUrl: string
    autoStart: boolean
    autoExpose: boolean
    preferHttps: boolean
    tailnetOutbound: boolean
    directOrigin?: string
    directActive: boolean
    directPairingCode?: string
    directCertFingerprint?: string
    deviceName: string
    deviceIcon: DeviceIconId
    scratchRootDir: string
  }
  recentLogs: SidecarLogEntry[]
}

/* ── Remote Control & Multi-Device Forwarding Types ─────────────────────── */

export type RemoteAuthRequestStatus = 'pending' | 'approved' | 'rejected' | 'expired'

export interface IncomingAuthRequest {
  peerId: string
  requestId: string
  clientId: string
  clientName: string
  clientHost: string
  clientOs: string
  verificationCode: string
  status: RemoteAuthRequestStatus
  createdAt: string
  expiresAt: string
}

export interface AuthorizedController {
  id: string
  clientId: string
  clientName: string
  clientHost: string
  clientOs: string
  peerId: string
  createdAt: string
  lastSeenAt: string
}

export interface RemoteSessionNode {
  sessionId: string
  title: string
  workspaceId?: string
  cwd?: string
  updatedAt: number
  running: boolean
  blank: boolean
  pendingApprovals: number
  pendingQuestions: number
}

export interface RemoteProjectNode {
  workspaceId: string
  title: string
  path?: string
  isUnassigned?: boolean
  sessions: RemoteSessionNode[]
}

export interface RemoteDeviceTree {
  deviceName: string
  deviceIcon?: DeviceIconId
  hostname: string
  os: string
  updatedAt: string
  projects: RemoteProjectNode[]
}

export type RemoteDeviceStatus = 'disconnected' | 'pending-approval' | 'connected' | 'rejected' | 'error'

export interface ConnectedRemoteDevice {
  id: string
  name: string
  customName?: boolean
  icon?: DeviceIconId
  hostname: string
  os: string
  mode: ConnectionMode
  targetUrl: string
  status: RemoteDeviceStatus
  verificationCode?: string
  requestId?: string
  hasGrant: boolean
  /** True when this paired device is offline and automatically retrying in the background. */
  reconnecting?: boolean
  retryCount?: number
  nextRetryAt?: string
  lastError?: string
  lastSyncedAt?: string
  tree?: RemoteDeviceTree
}

export interface ForwardedApprovalRequest {
  id: string
  sessionId: string
  toolName: string
  callId?: string
  reason?: string
  displayReason?: string
  createdAt: string
}

export interface ForwardedQuestionOption {
  label: string
  description?: string
}

export interface ForwardedQuestionItem {
  question: string
  header?: string
  multiSelect?: boolean
  options?: ForwardedQuestionOption[]
}

export interface ForwardedQuestionRequest {
  id: string
  sessionId: string
  questions: ForwardedQuestionItem[]
  createdAt: string
}

export interface RemoteSessionEventItem {
  seq: number
  type: string
  time?: number
  data: unknown
}

export interface RemotePermissionOption {
  value: string
  name: string
  description?: string
}

export interface RemoteModelOption {
  provider: string
  providerName: string
  id: string
  name: string
  reasoningEfforts?: Array<{ id: string; name: string }>
}

export interface RemoteSessionControls {
  permissionPreset?: string
  permissionOptions?: RemotePermissionOption[]
  planActive?: boolean
  model?: {
    provider: string
    model: string
    reasoningEffort?: string
  }
  modelOptions?: RemoteModelOption[]
}

export interface RemoteSessionDetail {
  sessionId: string
  title: string
  workspaceId?: string
  cwd?: string
  running: boolean
  events: RemoteSessionEventItem[]
  pendingApprovals: ForwardedApprovalRequest[]
  pendingQuestions: ForwardedQuestionRequest[]
  controls?: RemoteSessionControls
  streamingText?: string
  streamingThinking?: string
}

export interface RemoteControlStateSnapshot {
  deviceName: string
  deviceIcon: DeviceIconId
  os: string
  remoteControlOrigin: string | null
  incomingRequests: IncomingAuthRequest[]
  authorizedControllers: AuthorizedController[]
  remoteDevices: ConnectedRemoteDevice[]
}
