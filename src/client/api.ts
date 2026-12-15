import type {
  ConnectParams,
  ConnectedRemoteDevice,
  ConnectionMode,
  ConnectionTestResult,
  IncomingAuthRequest,
  LoginParams,
  OpenConnectionResult,
  PingResult,
  RemoteControlStateSnapshot,
  RemoteSessionDetail,
  SaveConnectionInput,
  SavedConnection,
  TailscaleApiSnapshot,
  TunnelStatus,
} from '../types.js'

interface ApiEnvelope<T> {
  ok: boolean
  data?: T
  error?: string
}

type TransportFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

function resolveTransportFetch(): { fetcher: TransportFetch; isCustomTransport: boolean } {
  const transport = (globalThis as { __DSH_TRANSPORT__?: { fetch?: TransportFetch } }).__DSH_TRANSPORT__
  if (typeof transport?.fetch === 'function') {
    return { fetcher: transport.fetch, isCustomTransport: true }
  }
  return { fetcher: globalThis.fetch.bind(globalThis), isCustomTransport: false }
}

function apiUrl(subpath: string, isCustomTransport: boolean): string {
  const relativeRoute = `api/tailscale/${subpath}`
  // DSH Desktop / worker transports resolve document-relative routes against the Host root directly.
  if (isCustomTransport) {
    return relativeRoute
  }
  const base = typeof document !== 'undefined' && document.baseURI ? document.baseURI : 'http://127.0.0.1/'
  return new URL(relativeRoute, base).toString()
}

async function requestJson<T>(subpath: string, method: 'GET' | 'POST', body?: unknown): Promise<T> {
  const { fetcher, isCustomTransport } = resolveTransportFetch()
  const init: RequestInit = {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    headers: {
      accept: 'application/json',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }

  const response = await fetcher(apiUrl(subpath, isCustomTransport), init)
  let parsed: ApiEnvelope<T> | null = null
  try {
    parsed = (await response.json()) as ApiEnvelope<T>
  } catch {
    throw new Error(`HTTP ${response.status}: ${response.statusText}`)
  }

  if (!response.ok || !parsed?.ok || parsed.data === undefined) {
    throw new Error(parsed?.error || `Request failed (${response.status})`)
  }
  return parsed.data
}

export const tailscaleApi = {
  getStatus(): Promise<TailscaleApiSnapshot> {
    return requestJson<TailscaleApiSnapshot>('status', 'GET')
  },
  login(params: LoginParams): Promise<TailscaleApiSnapshot> {
    return requestJson<TailscaleApiSnapshot>('login', 'POST', params)
  },
  logout(): Promise<TailscaleApiSnapshot> {
    return requestJson<TailscaleApiSnapshot>('logout', 'POST', {})
  },
  expose(params: {
    enabled: boolean
    targetUrl?: string
    preferHttps?: boolean
    pairingCode?: string
  }): Promise<TailscaleApiSnapshot> {
    return requestJson<TailscaleApiSnapshot>('expose', 'POST', params)
  },
  connect(params: ConnectParams): Promise<{ tunnel: TunnelStatus; snapshot: TailscaleApiSnapshot }> {
    return requestJson<{ tunnel: TunnelStatus; snapshot: TailscaleApiSnapshot }>('connect', 'POST', params)
  },
  disconnect(id: string): Promise<TailscaleApiSnapshot> {
    return requestJson<TailscaleApiSnapshot>('disconnect', 'POST', { id })
  },
  ping(target: string): Promise<PingResult> {
    return requestJson<PingResult>('ping', 'POST', { target })
  },
  saveConnection(
    input: SaveConnectionInput,
  ): Promise<{ connection: SavedConnection; snapshot: TailscaleApiSnapshot }> {
    return requestJson<{ connection: SavedConnection; snapshot: TailscaleApiSnapshot }>(
      'connections/save',
      'POST',
      input,
    )
  },
  deleteConnection(id: string): Promise<TailscaleApiSnapshot> {
    return requestJson<TailscaleApiSnapshot>('connections/delete', 'POST', { id })
  },
  testConnection(params: {
    id?: string
    targetUrl?: string
    pairingCode?: string
  }): Promise<ConnectionTestResult> {
    return requestJson<ConnectionTestResult>('connections/test', 'POST', params)
  },
  openSavedConnection(id: string): Promise<OpenConnectionResult> {
    return requestJson<OpenConnectionResult>('connections/open', 'POST', { id })
  },
  openUrl(url: string): Promise<{ url: string }> {
    return requestJson<{ url: string }>('open-url', 'POST', { url })
  },

  /* ── Remote Control & Multi-Device Forwarding ───────────────────────── */
  getRcState(): Promise<RemoteControlStateSnapshot> {
    return requestJson<RemoteControlStateSnapshot>('rc/state', 'GET')
  },
  decideIncomingAuth(requestId: string, approve: boolean): Promise<{
    request: IncomingAuthRequest
    state: RemoteControlStateSnapshot
  }> {
    return requestJson('rc/incoming/decide', 'POST', { requestId, approve })
  },
  revokeGrant(grantId: string): Promise<RemoteControlStateSnapshot> {
    return requestJson('rc/grants/revoke', 'POST', { grantId })
  },
  connectRemoteDevice(params: {
    id?: string
    name?: string
    mode: ConnectionMode
    targetUrl: string
    pairingCode?: string
  }): Promise<{ device: ConnectedRemoteDevice; state: RemoteControlStateSnapshot }> {
    return requestJson('rc/devices/connect', 'POST', params)
  },
  refreshRemoteDevice(deviceId: string): Promise<{
    device: ConnectedRemoteDevice
    state: RemoteControlStateSnapshot
  }> {
    return requestJson('rc/devices/refresh', 'POST', { deviceId })
  },
  disconnectRemoteDevice(deviceId: string): Promise<RemoteControlStateSnapshot> {
    return requestJson('rc/devices/disconnect', 'POST', { deviceId })
  },
  removeRemoteDevice(deviceId: string): Promise<RemoteControlStateSnapshot> {
    return requestJson('rc/devices/remove', 'POST', { deviceId })
  },
  getRemoteSession(deviceId: string, sessionId: string): Promise<RemoteSessionDetail> {
    return requestJson('rc/devices/session', 'POST', { deviceId, sessionId })
  },
  createRemoteSession(
    deviceId: string,
    workspaceId?: string,
    cwd?: string,
  ): Promise<{ sessionId: string; workspaceId?: string; device: ConnectedRemoteDevice; state: RemoteControlStateSnapshot }> {
    return requestJson('rc/devices/session/create', 'POST', { deviceId, workspaceId, cwd })
  },
  sendRemotePrompt(deviceId: string, sessionId: string, text: string): Promise<{ accepted: boolean }> {
    return requestJson('rc/devices/session/prompt', 'POST', { deviceId, sessionId, text })
  },
  cancelRemoteSession(deviceId: string, sessionId: string): Promise<{ cancelled: boolean }> {
    return requestJson('rc/devices/session/cancel', 'POST', { deviceId, sessionId })
  },
  decideRemoteApproval(
    deviceId: string,
    approvalId: string,
    decision: 'allowed-once' | 'rejected',
  ): Promise<{ decided: boolean; decision: string }> {
    return requestJson('rc/devices/approval/decide', 'POST', { deviceId, approvalId, decision })
  },
  answerRemoteQuestion(
    deviceId: string,
    questionId: string,
    answers: Record<string, string | string[]>,
  ): Promise<{ answered: boolean }> {
    return requestJson('rc/devices/question/answer', 'POST', { deviceId, questionId, answers })
  },
}
